import fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { verificationBrowser } from './browser.mjs';
import { sameCapture } from './capture.mjs';
import { PlaytestArchive, playtestRuntimeAssets, readPlaytestArchive, withPlaytestSnapshot, publishPlaytestClip, readPlaytestStoreField,
  parsePlaytestActions, readCandidateChecks, compatiblePlaytestCandidate } from '../playtest-archive.mjs';
import { check, manifest, hash, atomic, json, difference } from './files.mjs';

const tool = fileURLToPath(new URL('../playtest-archive.mjs', import.meta.url));
export const identity = ({ buildKey, artifactId, releaseId }) => ({ buildKey, artifactId, releaseId });
const sameBuild = (expected, actual) => ['artifactId','buildKey','releaseId'].every(k => expected[k] && expected[k] === actual?.[k]);
const controls = ['PATH', 'HOME', 'LANG', 'TMPDIR', 'DISPLAY', 'BROWSER_EXECUTABLE', 'PLAYWRIGHT_BROWSERS_PATH', 'GODOT', 'GODOT_IMPORTER'];
export async function runTool(cwd, args, signal, entry = tool) {
  signal?.throwIfAborted();
  const env = Object.fromEntries(controls.filter(k => process.env[k]).map(k => [k,process.env[k]]));
  if (entry === tool) {
    env.BROWSER_EXECUTABLE = await verificationBrowser(signal);
    signal?.throwIfAborted();
  }
  const child = spawn(process.execPath, [entry, ...args], { cwd, env, detached: true, stdio: ['ignore','pipe','pipe'] });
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

export async function opened(file, read, options) {
  const { archive, close } = await readPlaytestArchive(file, options);
  try { return await read(archive); } finally { close(); }
}

// Keep the build immutable. The preview origin and run generation belong to
// one server process, never to the version stored on disk.
function launchOf(header) {
  const { releaseId, candidateId, descriptorHash, buildKey, artifactId, sourceRevision, packs, compiled } = header;
  const { generation, releaseContext: context, ...manifest } = compiled;
  const { releaseRoot, ...releaseContext } = context ?? {};
  return { version:1, releaseId, candidateId, descriptorHash, buildKey, artifactId, sourceRevision, packs,
    compiled:{...manifest,releaseContext} };
}

export function preparePlayer({ source, site, signal, builds }) {
  const entry = fileURLToPath(new URL('./build.mjs', import.meta.url));
  return runTool(source, [site, builds], signal, entry);
}

// Both compilation and verified archives write assets by digest. Only the project
// owner publishes the version manifest, after checking the source and authority.
export function storeBuild(builds, header, project, pack) {
  check(header.packs.length === 1 && !header.clip && header.compiled.variant === 'single-pack', 'expected_single_pack');
  check(JSON.parse(project).files?.['res://src/start.ts'], 'missing_source');
  const launch = launchOf(header);
  const projectDigest = hash(project);
  check(hash(pack) === launch.packs[0], 'wrong_build');
  for (const [digest, bytes] of [[projectDigest, Buffer.from(project)], [launch.packs[0], Buffer.from(pack)]]) {
    const dest = path.join(builds, digest);
    if (!fs.existsSync(dest)) atomic(dest, bytes);
    check(hash(fs.readFileSync(dest)) === digest, 'corrupt_build');
  }
  return { launch, projectDigest };
}

export function executionFiles({launch}, builds, site) {
  const release = json(path.join(site,'engine-release.json'));
  const manifest = json(path.join(site,'manifest.json'));
  const assets = [
    {path:'engine-release.json',sha256:launch.descriptorHash},
    {path:'manifest.json',sha256:launch.candidateId},
    ...playtestRuntimeAssets(release,manifest)
  ];
  const pack = launch.packs[0];
  check(/^[a-f0-9]{64}$/.test(pack),'wrong_build');
  return [...assets.map(({path:name,sha256})=>({path:name,sha256,file:path.join(site,name)})),
    {path:'packs/'+pack+'.pck',sha256:pack,file:path.join(builds,pack)}];
}

// This private format is a complete original timeline without executable
// assets or editable opinions. Normal downloads still require validatePortable.
export function recording(file, read) {
  return opened(file,archive=>{
    const paths=archive.paths(), track=paths[0];
    check(!archive.header.clip && !archive.header.derivedFrom && !archive.hasRollingRetention &&
      paths.length===1 && track.id==='original' && track.state!=='recording' && track.through>0 &&
      archive.assetEntries().length===0, 'wrong_recording');
    const observations=archive.observations('original');
    const [origin]=observations;
    check(observations.length===1 && origin.step===0 && origin.kind==='studio-recording' &&
      origin.data?.runId===archive.header.recordingRun.runId,'wrong_recording');
    return read(archive,origin.data,track.through);
  },{stateOnly:true});
}

function checkBuild(archive, build) {
  check(isDeepStrictEqual(build.launch,launchOf(archive.header)) &&
    build.projectDigest===hash(archive.project()),'wrong_build');
}

export function validateEvidence(file, notes, projectId, lookup, knownBuild, receipt) {
  return recording(file,async (archive,data,through)=>{
    check(data.projectId===projectId,'wrong_recording');
    checkBuild(archive,knownBuild(data.versionId));
    // Only reuse files whose digest was checked against a prior upload receipt.
    if (receipt) check(through===receipt.through && sameCapture(data,receipt.anchor),'wrong_recording');
    else await archive.validateRecording();
    const saved=[];
    for (const {feedbackId,revisionId,noteId,anchor,captureEpoch} of notes) {
      const item=lookup(feedbackId,revisionId);
      check(item.revisionId===revisionId && item.noteRevisionId===revisionId && item.sourceVersion===data.versionId &&
        item.noteId===noteId && sameCapture(data,anchor) && sameCapture(data,item.anchor) &&
        sameBuild(archive.header,item.anchor) && anchor.step>0 && anchor.timeline==='original' &&
        item.anchor.timeline===anchor.timeline && item.anchor.step===anchor.step,'wrong_note');
      if (anchor.step>through) continue;
      const {frameId}=archive.frameTarget('original',anchor.step);
      check(frameId && (!anchor.frameId || anchor.frameId===frameId) &&
        (!item.anchor.frameId || item.anchor.frameId===frameId),'wrong_frame');
      check(!item.evidence || item.evidence.anchor.frameId===frameId,'wrong_frame');
      saved.push({feedbackId,revisionId,noteId,anchor:{...item.anchor,frameId},through,captureEpoch});
    }
    return saved;
  });
}

export function evidenceFrame(file, item) {
  return recording(file,(archive,data,through)=>{
    const {frameId,step,timeline}=item.evidence.anchor;
    check(through===item.evidence.through && sameCapture(data,item.evidence.anchor) &&
      sameBuild(archive.header,item.evidence.anchor),'wrong_recording');
    const {frame}=archive.frameTarget(timeline,step,frameId);
    return {frameId,step,through,store:frame.store,assertions:frame.assertions,input:frame.input??[], ...identity(archive.header)};
  });
}

export async function derive(file, item, output, targetStep, signal, build, assets, compare) {
  const {frameId,step,timeline}=item.evidence.anchor;
  check(Number.isSafeInteger(targetStep) && targetStep>=step && step>0,'invalid_target_step');
  check(targetStep<=item.evidence.through,'missing_prefix');
  const target={feedbackId:item.noteId,frameId,step};
  let digest, proof;
  const published=await publishPlaytestClip(output, db=>withPlaytestSnapshot(file,async (_,archive)=>{
    checkBuild(archive,build);
    check(archive.paths()[0].through===item.evidence.through,'missing_prefix');
    archive.addFeedback(timeline,step,item.text,frameId,item.noteId);
    const clip=await archive.extractClip(db,timeline,Math.max(1,step-180),targetStep,{
      feedbackScope:'single',replayPrefix:true,referenceAssets:true,feedbackTarget:target
    });
    const result=PlaytestArchive.open(db);
    for (const asset of assets) {
      signal?.throwIfAborted();
      check(fs.existsSync(asset.file),'missing_build','原版运行资源缺失，请恢复对应的游戏包或 Kit。');
      await result.addAsset({path:asset.path,sha256:asset.sha256,bytes:await fs.promises.readFile(asset.file)});
    }
    check(!result.sharedEngine && result.feedbackById('original',item.noteId,target).text===item.text,'wrong_note');
    // Candidate comparison already replays the original. Pin its input independently.
    if (compare) digest=await result.timelineDigest('original',targetStep);
    return clip;
  }),async temporary=>{
    if (!compare) return runTool(path.dirname(output),['verify',temporary],signal);
    proof=await compare(temporary);
    check(proof.sourceTimelineSha256===digest,'mismatched_feedback');
    return proof;
  });
  return compare ? {...published,proof} : published;
}

function summary(result, reference) {
  const tests = result.tests;
  check(result.ok && tests?.length && tests.every(t=>t.ok && t.capture?.ok && t.capture.committedThrough > 0 &&
    t.replay?.ok && sameBuild(reference,t.capture) && t.checks.every(c=>c.ok)), 'regression_failed');
  return { cases:tests.length, checks:tests.reduce((n,t)=>n+t.checks.length,0) };
}

// Keep inputs and measured fields fixed. A changed expectation needs creator approval.
function protectTests(base, source, original, input) {
  const suite = root => json(path.join(root,'tests/jump.json')).tests;
  const next = suite(source), changes = [];
  for (const {checks = [], ...scenario} of suite(base)) {
    const current = next.find(t=>t.name===scenario.name);
    const {checks: actual = [], ...candidate} = current ?? {};
    const unchanged = [scenario.input, scenario.storage].filter(Boolean).every(ref=>{
      const file=path.join('tests',ref);
      return original.files[file]===input.files[file];
    });
    const message = '必须保留已有用例、输入、存档和检查位置。受影响的用例为 '+scenario.name;
    check(unchanged && isDeepStrictEqual(candidate,scenario) && Array.isArray(actual),'protected_test',message);
    for (const {at,field,equals} of checks) {
      const match = actual.find(c=>c.at===at && c.field===field);
      check(match && Object.hasOwn(match,'equals'),'protected_test',message);
      if (!isDeepStrictEqual(equals,match.equals))
        changes.push({name:scenario.name,at,field,before:equals,after:match.equals});
    }
  }
  return changes;
}

async function checkedValues(task,proof,baseline) {
  const {mode,checks,targetStep}=task;
  if (mode==='regression') return checks.map(({at,field,equals})=>{
    const before=readPlaytestStoreField(proof.original.event.frame,field);
    const after=readPlaytestStoreField(proof.candidate.event.frame,field);
    check(isDeepStrictEqual(before,equals) && isDeepStrictEqual(after,equals),'regression_failed',field);
    return {at:targetStep,field,equals,before,after};
  });
  // The repair comparator verified every candidate value against equals.
  // Recover the original values from the exact input used for this comparison.
  return opened(baseline,archive=>checks.map(({at,field,equals})=>{
    const step=at==='last'?targetStep:at;
    // Checks can precede the clip's visible range, including the initial state.
    const frame=step===0 ? archive.header.initial : archive.replayFrames('original',step,step)[0];
    const before=readPlaytestStoreField(frame,field);
    check(before!==undefined,'missing_original_field',field);
    return {at:step,field,equals,before,after:equals};
  }));
}

function validateTask(task,member,baseVersion) {
  const {mode,reason,assertion,targetStep,preserveThrough=0,checks,steps}=task;
  if (mode==='manual') {
    check(typeof reason==='string' && reason.trim() && reason.length<=1024,'missing_manual_reason','请写明需要人工试玩确认的步骤');
    return;
  }
  check(['repair','regression'].includes(mode) && typeof assertion==='string' && assertion.trim() &&
    Number.isSafeInteger(targetStep) && targetStep>0 && Number.isSafeInteger(preserveThrough) &&
    preserveThrough>=0 && preserveThrough<=targetStep && Array.isArray(checks) && checks.length,'invalid_comparison');
  if (mode==='repair') readCandidateChecks(mode,checks,targetStep);
  else for (const c of checks) check((c?.at==='last'||c?.at===targetStep) && typeof c.field==='string' &&
    c.field.startsWith('/') && c.equals!==undefined,'invalid_regression_check');
  if (steps!==undefined) {
    parsePlaytestActions({steps});
    const limit=steps.reduce((n,s)=>n+s.steps,0);
    check(targetStep<=limit && (steps.some(s=>s.until) || targetStep===limit),
      'invalid_target_step','目标步应与重录末步一致');
  } else {
    check(member.sourceVersion===baseVersion && member.evidence,'rerecord_required','请在当前采纳版提供 steps 重录');
    check(targetStep>=member.evidence.anchor.step && targetStep<=member.evidence.through,
      'invalid_target_step','目标步须在标记和本条已送达末步之间');
  }
}

// Only inspect the header here. Extracting the verified build still audits all assets.
export const contractOf=file=>opened(file,archive=>archive.header.contract,{stateOnly:true});
function requireTarget(contract,task) {
  check(contract.assertions[task.assertion]==='target','invalid_assertion',task.assertion+' 必须是原版声明的 target 断言');
}

export function comparisonFailure(number,{failure,preserveThrough,firstDifference,firstDifferenceDetail,firstAssertionMismatch}) {
  const detail={number,failure};
  if (failure==='non-target-assertion-changed' && firstAssertionMismatch) {
    const {step,names}=firstAssertionMismatch;
    detail.firstAssertionMismatch={step,names:names.slice(0,5)};
  }
  if (failure!=='preserved-prefix-changed') return detail;
  if (firstDifferenceDetail) {
    const {path,beforeFound,afterFound}=firstDifferenceDetail;
    detail.firstDifferenceDetail={path,beforeFound,afterFound};
  }
  return {...detail,preserveThrough,firstDifference};
}

export async function verifyProject({ builds, source, base, site, dir, scratchRoot, members, plan, evidence, exportClip, signal, baseVersion, checkLease }) {
  const input = manifest(source), original = manifest(base);
  const report = { ok:false, planDigest:hash(JSON.stringify(plan)), sourceDigest:input.digest, baseVersion, changedFiles:difference(original.files,input.files), items:[] };
  const execute = (cwd,args) => {
    checkLease();
    return runTool(cwd,args,signal);
  };
  const scratch=fs.mkdtempSync(path.join(scratchRoot,'run-'));
  try {
    check(Array.isArray(plan.items) && plan.items.length === members.length &&
      members.every(m=>plan.items.filter(i=>i?.feedbackId===m.feedbackId && i.revisionId===m.revisionId).length===1), 'incomplete_plan');
    const tasks=members.map(m=>plan.items.find(i=>i.feedbackId===m.feedbackId));
    tasks.forEach((task,i)=>validateTask(task,members[i],baseVersion));
    const contracts=new Map();
    for (const [i,task] of tasks.entries()) {
      if (task.mode==='manual' || task.steps) continue;
      const contract=await recording(evidence(members[i]),a=>a.header.contract);
      requireTarget(contract,task);
      contracts.set(task,contract);
    }
    report.testChanges = protectTests(base,source,original,input);
    if (plan.testChangeSummary !== undefined) {
      const summaryText=plan.testChangeSummary;
      check(typeof summaryText==='string' && summaryText.trim() && [...summaryText.trim()].length<=240,
        'invalid_plan','testChangeSummary 须为 1 至 240 字的说明');
      if (report.testChanges.length) report.testChangeSummary=summaryText.trim();
    }
    atomic(path.join(dir,'plan.json'),plan);
    const primary = await execute(source,['test','tests/jump.json','--site',site,'--out',path.join(scratch,'tests')]);
    const jump = primary.tests.find(t=>t.name==='jump');
    const build = identity(jump.capture);
    report.build = build;
    report.regression = summary(primary,build);
    const candidate=tasks.some(t=>t.mode!=='manual') && await contractOf(jump.archive);
    for (const [i,task] of tasks.entries()) {
      const member=members[i];
      const {feedbackId,revisionId,mode} = task;
      const item = {feedbackId,revisionId,mode};
      if (mode==='manual') {
        report.items.push({...item,reason:task.reason,verification:'manual'});
        continue;
      }
      let baseline;
      const args = ['--candidate',path.join(source,'game'),'--site',site,'--entry','src/start.ts',
        '--assertion',task.assertion,'--preserve-through',String(task.preserveThrough ?? 0),
        '--candidate-mode',mode];
      if (mode==='repair') args.push('--checks',JSON.stringify(task.checks));
      if (task.steps) {
        // User intent re-recorded on a newer accepted baseline. Keep its new frame identities.
        const actions = path.join(scratch,feedbackId+'.json');
        atomic(actions,{steps:task.steps});
        baseline = path.join(scratch,feedbackId+'-base.godotrecord');
        await execute(base,['record','game','--entry','src/start.ts','--site',site,'--input',actions,'--out',baseline]);
        item.baseline='new-recording';
        contracts.set(task,await contractOf(baseline));
        requireTarget(contracts.get(task),task);
      }
      check(compatiblePlaytestCandidate(contracts.get(task),candidate),'incompatible_candidate',
        '候选与基线的输入动作、时钟或断言合同不兼容。新增动作请在候选用例中覆盖并列出手动试玩步骤。');
      args.push('--step',String(task.targetStep));
      const compare=file=>execute(source,['verify',file,...args]).catch(error=>{
        const comparison=error.report?.candidate?.comparison;
        if (comparison?.failure) error.detail=comparisonFailure(member.number,comparison);
        throw error;
      });
      let proof;
      if (task.steps) proof=await compare(baseline);
      else {
        baseline = path.join(scratch,feedbackId+'.godotrecord');
        args.push('--feedback-id',member.noteId);
        const clip = await exportClip(member,baseline,task.targetStep,compare);
        item.clipDigest=clip.timelineSha256;
        item.evidence=member.evidence.digest;
        proof=clip.proof;
      }
      atomic(path.join(dir,feedbackId+'-report.json'),proof);
      check(proof.ok && proof.verification==='verified' && proof.through===task.targetStep &&
        sameBuild(build,proof.candidate) && proof.candidate.run?.runId, 'mismatched_candidate');
      if (!task.steps) {
        const {step,frameId,runId,buildKey,artifactId,releaseId}=member.evidence.anchor;
        const feedback=proof.plan?.feedback;
        check(feedback?.feedbackId===member.noteId && feedback.frameId===frameId && feedback.step===step &&
          feedback.textSha256===hash(member.text) && proof.plan.targetStep===task.targetStep &&
          proof.plan.sourceTimelineSha256===item.clipDigest &&
          proof.plan.sourceTimeline===member.evidence.anchor.timeline && proof.plan.recordingRunId===runId &&
          proof.source?.recordingRun?.runId===runId && sameBuild({buildKey,artifactId,releaseId},proof.plan) &&
          sameBuild(proof.plan,proof.source),'mismatched_feedback');
        item.feedback=feedback;
      }
      const comparison=proof.candidate.comparison;
      report.items.push({...item, targetStep:task.targetStep,verification:proof.verification,
        assertion:comparison.assertion,assertionValues:comparison.assertionValues,preserveThrough:comparison.preserveThrough,
        checks:await checkedValues(task,proof,baseline),
        runId:proof.candidate.run.runId,sourceTimelineSha256:proof.sourceTimelineSha256});
    }
    const prepared = await opened(jump.archive, async archive => {
      check(sameBuild(build, archive.header), 'wrong_build');
      const pack = await archive.asset('packs/' + archive.header.packs[0] + '.pck');
      return storeBuild(builds, archive.header, archive.project(), pack.bytes);
    });
    check(manifest(source).digest===input.digest && manifest(base).digest===original.digest,'changed_source');
    checkLease();
    report.ok=true;
    return { report, prepared };
  } catch(error) {
    const failed = error.report;
    if (failed) atomic(path.join(dir,'failed.json'),failed);
    error.detail = { ...error.detail, verification:failed?.verification, mismatch:failed?.candidate?.comparison?.checks?.candidate?.mismatched,
      tests:failed?.tests?.filter(t=>!t.ok).map(t=>({name:t.name,error:t.error,checks:t.checks.filter(c=>!c.ok).slice(0,5)})) };
    throw error;
  } finally { fs.rmSync(scratch,{recursive:true,force:true}); }
}
