import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { prepareWorkerRelease } from '../packages/engine/dist/browser/release-adapter.js';
import { prepareArchivedPlaytest } from '../packages/project-tools/dist/browser/playtest.js';
import { playtestDigest } from '../packages/engine/dist/playtest/archive.js';
import { approvedPlaytestBuild, approvedPlaytestContract, playtestApprovalsPath } from '../apps/playground/src/playtest-approval.ts';

/** A local publisher explicitly selects this trusted site. Never read its approvals from the recording. */
export async function approvePlayerContinuation(archive, directory, previewRoot) {
  const load = name => readFile(join(directory, name));
  const descriptorBytes = await load('engine-release.json'), siteManifestBytes = await load('manifest.json');
  const { facts } = await prepareWorkerRelease({ descriptorBytes, siteManifestBytes, previewBaseUrl: previewRoot.href,
    presentationBackend: 'direct', allowedOrigins: [previewRoot.origin], cachePolicy: 'revalidate' });
  const { header } = archive;
  const site = JSON.parse(siteManifestBytes);
  const expected = site.payloads?.[playtestApprovalsPath];
  if (site.runtimeProfile !== 'full-engine-v1' || site.engineTarget !== 'template_debug' || !expected || expected.bytes > 4096)
    throw Error('所选站点没有续玩核准信息');
  const data = await load(playtestApprovalsPath);
  if (data.byteLength !== expected.bytes || await playtestDigest(data) !== expected.sha256)
    throw Error('续玩核准信息与发布清单不匹配');
  const approved = approvedPlaytestBuild(JSON.parse(data), { candidateId: facts.candidateId,
    releaseId: facts.releaseId, descriptorHash: facts.descriptorSha256 }, header);
  if (!approved || !approvedPlaytestContract(approved.template, header.contract))
    throw Error('所选站点未核准此归档版本或构建的续玩');
  await prepareArchivedPlaytest(header, facts, async hash => (await archive.asset('packs/' + hash + '.pck')).bytes);
  return approved;
}
