import type { PlaytestHeader } from '@godot-js/engine/playtest/archive';
import { fetchReleaseAsset, loadReleaseContext, loadReleaseInputs } from './engine-assets';
import { approvedPlaytestBuild, approvedPlaytestContract, playtestApprovalsPath } from './playtest-approval';

/** Fetch only from the installed editor release, never from an imported archive. */
export async function loadTrialBuilds() {
  const [{ siteManifestBytes }, context] = await Promise.all([loadReleaseInputs(), loadReleaseContext()]);
  if (!siteManifestBytes || !context.candidateId) return;
  const host = JSON.parse(new TextDecoder().decode(siteManifestBytes));
  const asset = host.payloads?.[playtestApprovalsPath];
  if (host.runtimeProfile !== 'full-engine-v1' || host.engineTarget !== 'template_debug' || !asset || asset.bytes > 4096) return;
  const data = await fetchReleaseAsset({ ...asset, path: playtestApprovalsPath });
  const list = JSON.parse(new TextDecoder().decode(data));
  const site = { releaseId: context.engineReleaseId, descriptorHash: context.descriptorHash, candidateId: context.candidateId };
  return (header: PlaytestHeader) => {
    const approved = approvedPlaytestBuild(list, site, header);
    return !!approved && !header.clip && !!approvedPlaytestContract(approved.template, header.contract);
  };
}
