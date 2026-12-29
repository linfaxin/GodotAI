import fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { bundlePlaytestReplay, readPlaytestArchive, publishPlaytestClip } from '../playtest-archive.mjs';
import { check, manifest, hash, atomic, copyProject } from './files.mjs';

const tool = fileURLToPath(new URL('../playtest-archive.mjs', import.meta.url));
export const identity = ({ buildKey, artifactId, releaseId }) => ({ buildKey, artifactId, releaseId });
const sameBuild = (expected, actual) => ['artifactId','buildKey','releaseId'].every(k => expected[k] && expected[k] === actual?.[k]);
const controls = ['PATH', 'HOME', 'LANG', 'TMPDIR', 'DISPLAY', 'BROWSER_EXECUTABLE', 'PLAYWRIGHT_BROWSERS_PATH', 'GODOT', 'GODOT_IMPORTER'];
export async function runTool(cwd, args, signal) {
  const env = Object.fromEntries(controls.filter(k => process.env[k]).map(k => [k,process.env[k]]));
  const child = spawn(process.execPath, [tool, ...args], { cwd, env, detached: true, stdio: ['ignore','pipe','pipe'] });
  const stop = () => { try { process.kill(-child.pid, 'SIGTERM'); } catch {} };
  signal?.addEventListener('abort', stop, { once: true });
  const timer = setTimeout(stop, 15 * 60000);
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; if (stdout.length > 32 * 1024 ** 2) stop(); });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
  try {
    const code = await new Promise((resolve,reject) => child.once('error',reject).once('close',resolve));
    if (code !== 0) {
      let report;
      try { report = JSON.parse(stdout); } catch {}
      throw Object.assign(Error(stderr || '游戏运行或检查失败，请查看报告'), { code: 'verification_failed', report });
    }
    return JSON.parse(stdout);
  } finally { clearTimeout(timer); signal?.removeEventListener('abort', stop); }
}

export async function opened(file, read) {
  const { archive, close } = await readPlaytestArchive(file);
  try { return await read(archive); } finally { close(); }
}

export async function preparePlayer({ dir, source, site, previewBase, signal, sample }) {
  const archiveFile = sample || path.join(dir, 'initial.godotrecord');
  if (!sample) {
    const input = path.join(dir,'initial.json');
    atomic(input, {steps:[{steps: 1, input: []}]});
    await runTool(source, ['record','game','--entry','src/start.ts','--site',site,'--input',input,'--out',archiveFile], signal);
  }
  return opened(archiveFile, async archive => {
    check(archive.header.packs.length === 1 && !archive.header.clip, 'expected_single_pack');
    const project = archive.project();
    check(JSON.parse(project).files?.['res://src/start.ts'], 'missing_source');
    const out = path.join(dir,'web');
    await bundlePlaytestReplay(archive, { out, playerCapture:true, previewBase, includeRuntime:true });
    fs.writeFileSync(path.join(out,'player/project.json'), project, {flag:'wx'});
    return { ...identity(archive.header), projectDigest:hash(project), descriptorHash:archive.header.descriptorHash,
      candidateId:archive.header.candidateId, packs:archive.header.packs };
  });
}

export async function validateEvidence(file, notes, projectId, lookup, knownBuild) {
  return opened(file, async archive => {
    const { header } = archive;
    const data = archive.observations('original',0,0).find(o=>o.kind==='studio-recording')?.data;
    const track = archive.paths().find(p=>p.id==='original');
    check(!header.clip && track?.state && track.state !== 'recording' && data?.projectId === projectId
      && data.runId === header.recordingRun.runId, 'wrong_recording');
    const build = knownBuild(data.versionId);
    check(sameBuild(build, header) && build.projectDigest === hash(archive.project()) &&
      build.descriptorHash === header.descriptorHash && build.candidateId === header.candidateId
      && JSON.stringify(build.packs) === JSON.stringify(header.packs), 'wrong_build');
    const saved = [];
    for (const { feedbackId, revisionId, noteId, anchor, text } of notes) {
      const item = lookup(feedbackId, revisionId);
      check(item.revisionId === revisionId && item.sourceVersion === data.versionId && item.text === text
        && item.noteId === noteId && item.anchor && anchor?.timeline === 'original'
        && ['recordingId','runId','captureId'].every(k=>data[k] === anchor[k] && data[k] === item.anchor[k])
        && item.anchor.step === anchor.step && anchor.frameId, 'wrong_note');
      if (anchor.step > track.through) continue;
      let note;
      try { note = archive.feedbackById('original',noteId); }
      catch (error) { if (error.code === 'feedback_unavailable') continue; throw error; }
      check(note.frameId === anchor.frameId && note.step === anchor.step && note.text === item.text, 'wrong_frame');
      saved.push({feedbackId,revisionId,noteId,anchor,through:track.through});
    }
    return saved;
  });
}

export async function evidenceFrame(file, item) {
  return opened(file, archive => {
    const {frameId,step,timeline} = item.evidence.anchor ?? item.anchor;
    const {frame} = archive.frameTarget(timeline,step,frameId);
    archive.feedbackById(timeline,item.noteId,{step,frameId});
    return {frameId,step,through:archive.paths().find(p=>p.id===timeline).through,
      store:frame.store,assertions:frame.assertions,input:frame.input ?? [], ...identity(archive.header)};
  });
}

export async function derive(file, item, output, targetStep, signal) {
  const {frameId,step,timeline} = item.evidence.anchor ?? item.anchor;
  check(Number.isSafeInteger(targetStep) && targetStep >= step && step > 0, 'invalid_target_step');
  return publishPlaytestClip(output, db => opened(file, async archive => {
    check(archive.paths().find(p=>p.id===timeline).through >= targetStep, 'missing_prefix');
    const note = archive.feedbackById(timeline,item.noteId,{frameId,step});
    check(note.text === item.text, 'wrong_note');
    return archive.extractClip(db,timeline,Math.max(1,step-180),targetStep,{
      feedbackScope:'single', replayPrefix:true, feedbackTarget:{feedbackId:item.noteId,frameId,step},
    });
  }), temporary => runTool(path.dirname(output),['verify',temporary],signal));
}

function summary(result, reference) {
  const tests = result.tests;
  check(result.ok && tests?.length && tests.every(t=>t.ok && t.capture?.ok && t.capture.committedThrough > 0 &&
    t.replay?.ok && sameBuild(reference,t.capture) && t.checks.every(c=>c.ok)), 'regression_failed');
  return { cases:tests.length, checks:tests.reduce((n,t)=>n+t.checks.length,0) };
}

export async function verifyProject({ source, base, site, dir, members, plan, evidence, signal, baseVersion, checkLease }) {
  const input = manifest(source), original = manifest(base);
  const report = { ok:false, planDigest:hash(JSON.stringify(plan)), sourceDigest:input.digest, baseVersion, items:[] };
  const execute = (cwd,args) => {
    checkLease();
    return runTool(cwd,args,signal);
  };
  const regression = async (cwd,name) => execute(cwd,['test','tests/jump.json','--site',site,'--out',path.join(dir,name)]);
  try {
    check(Array.isArray(plan.items) && plan.items.length === members.length &&
      members.every(m=>plan.items.filter(i=>i.feedbackId===m.feedbackId && i.revisionId===m.revisionId).length===1), 'incomplete_plan');
    atomic(path.join(dir,'plan.json'),plan);
    const primary = await regression(source,'tests');
    const jump = primary.tests.find(t=>t.name==='jump');
    const build = identity(jump.capture);
    report.build = build;
    report.regression = summary(primary,build);
    // Freeze previous checks outside the candidate. An edited oracle cannot approve its own regression.
    const changed = [...new Set([...Object.keys(input.files),...Object.keys(original.files)])]
      .some(key=>key.startsWith('tests/') && input.files[key]!==original.files[key]);
    if (changed) {
      const guard = path.join(dir,'protected');
      copyProject(source,guard,input.digest);
      fs.renameSync(path.join(guard,'tests'),path.join(dir,'candidate-tests'));
      fs.cpSync(path.join(base,'tests'),path.join(guard,'tests'),{recursive:true});
      manifest(guard);
      report.protected = summary(await regression(guard,'protected-results'),build);
    } else report.protected = report.regression;
    for (const member of members) {
      const task = plan.items.find(i=>i.feedbackId===member.feedbackId);
      const {feedbackId,revisionId,mode} = task;
      const item = {feedbackId,revisionId,mode};
      if (mode==='manual') {
        check(typeof task.reason === 'string' && task.reason.trim() && task.reason.length <= 1024,'missing_manual_reason');
        report.items.push({...item,reason:task.reason,verification:'manual'});
        continue;
      }
      check(['repair','regression'].includes(mode) && typeof task.assertion==='string' &&
        Number.isSafeInteger(task.targetStep) && task.targetStep>0 &&
        Array.isArray(task.checks) && task.checks.length>0, 'invalid_comparison');
      let baseline;
      const args = ['--candidate',path.join(source,'game'),'--site',site,'--entry','src/start.ts',
        '--assertion',task.assertion,'--preserve-through',String(task.preserveThrough ?? 0),
        '--candidate-mode',mode];
      if (mode==='repair') args.push('--checks',JSON.stringify(task.checks));
      if (task.steps) {
        // User intent re-recorded on a newer accepted baseline. Keep its new frame identities.
        const actions = path.join(dir,feedbackId+'.json');
        atomic(actions,{steps:task.steps});
        baseline = path.join(dir,feedbackId+'-base.godotrecord');
        await execute(base,['record','game','--entry','src/start.ts','--site',site,'--input',actions,'--out',baseline]);
        item.baseline='new-recording';
      } else {
        check(member.sourceVersion===baseVersion && member.evidence, 'rerecord_required');
        baseline = path.join(dir,feedbackId+'.godotrecord');
        const clip = await derive(evidence(member),member,baseline,task.targetStep,signal);
        item.clipDigest=clip.timelineSha256;
        item.evidence=member.evidence.digest;
        args.push('--feedback-id',member.noteId);
      }
      args.push('--step',String(task.targetStep));
      const proof = await execute(source,['verify',baseline,...args]);
      atomic(path.join(dir,feedbackId+'-report.json'),proof);
      check(proof.ok && proof.verification==='verified' && proof.through===task.targetStep &&
        sameBuild(build,proof.candidate) && proof.candidate.run?.runId, 'mismatched_candidate');
      // The engine regression comparator checks target assertions, not project-specific values.
      // Independently protect explicit terminal values on both sides.
      if (mode==='regression') for (const c of task.checks) {
        check((c.at==='last'||c.at===task.targetStep) && c.field?.startsWith('/') && Object.hasOwn(c,'equals'), 'invalid_regression_check');
        for (const result of [proof.original,proof.candidate]) {
          let value=result.event.frame;
          for (const segment of c.field.slice(1).split('/')) {
            const key=segment.replaceAll('~1','/').replaceAll('~0','~');
            check(value!=null && Object.hasOwn(value,key),'missing_regression_field');
            value=value[key];
          }
          check(isDeepStrictEqual(value,c.equals),'regression_failed',c.field);
        }
      }
      report.items.push({...item, targetStep:task.targetStep,verification:proof.verification,
        runId:proof.candidate.run.runId,sourceTimelineSha256:proof.sourceTimelineSha256});
    }
    check(manifest(source).digest===input.digest && manifest(base).digest===original.digest,'changed_source');
    checkLease();
    report.ok=true;
    return report;
  } catch(error) {
    const failed = error.report;
    if (failed) atomic(path.join(dir,'failed.json'),failed);
    error.detail = { ...error.detail, verification:failed?.verification, mismatch:failed?.candidate?.comparison?.checks?.candidate?.mismatched,
      tests:failed?.tests?.filter(t=>!t.ok).map(t=>({name:t.name,error:t.error,checks:t.checks.filter(c=>!c.ok).slice(0,5)})) };
    throw error;
  } finally { atomic(path.join(dir,'report.json'),report); }
}
