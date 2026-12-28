import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { playtestApprovalsPath } from '../src/playtest-approval.ts';

/** Seal the exact output of the same compiler and pack selection used by compiler.worker.ts.
 * The enclosing manifest is hashed later. Never embed its candidateId in this file. */
export async function buildPlaytestApprovals(directory, target) {
  const output = path.join(directory, playtestApprovalsPath);
  await rm(output, { force: true });
  if (target !== 'template_debug') return;
  const release = path.join(directory, 'engine-release.json');
  const descriptor = JSON.parse(await readFile(release, 'utf8'));
  const execution = descriptor.execution ?? descriptor.engine.execution;
  if (descriptor.runtimeProfile !== 'full-engine-v1' || execution.executionModel !== 'window') return;
  const { prepareNodeProject } = await import('@godot-js/project-tools/node');
  const { compileProject } = await import('@godot-js/project-tools/compiler');
  const approvals = [];
  for (const [template, filename] of [['pointer', 'pointer-template.json'], ['counter', 'counter-template.json']]) {
    const project = path.join(directory, 'playtest', filename);
    const request = await prepareNodeProject({ project, release }, { skipPlaytestOutputs: true });
    const { variant, buildKey, artifactId } = await compileProject({ ...request, artifactSet: execution.artifactSetAbi === 1 });
    approvals.push({ template, variant, buildKey, artifactId });
  }
  await writeFile(output, JSON.stringify(approvals));
}
