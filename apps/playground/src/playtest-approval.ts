import type { PlaytestHeader } from '@godot-js/engine/playtest/archive';

export const playtestApprovalsPath = 'playtest/approved.json';

type Build = Pick<PlaytestHeader, 'releaseId' | 'descriptorHash' | 'candidateId' | 'buildKey' | 'artifactId'>;
type Template = 'pointer' | 'counter';
export type ApprovedPlaytestBuild = Build & { template: Template; variant: 'pack-set' | 'single-pack' };

/** Only call with the host's sealed list. A recording cannot authorize its own code. */
export function approvedPlaytestBuild(list: unknown, site: Pick<Build, 'releaseId' | 'descriptorHash' | 'candidateId'>,
  build: Build & { artifactSet?: unknown }): ApprovedPlaytestBuild | undefined {
  if (!Array.isArray(list) || !site.candidateId || site.candidateId !== build.candidateId
    || site.descriptorHash !== build.descriptorHash || site.releaseId !== build.releaseId) return;
  const { buildKey, artifactId } = build;
  const variant = build.artifactSet ? 'pack-set' : 'single-pack';
  const item = list.find(entry => entry?.variant === variant && entry.buildKey === buildKey && entry.artifactId === artifactId
    && (entry.template === 'pointer' || entry.template === 'counter'));
  if (item) return { releaseId: site.releaseId, descriptorHash: site.descriptorHash, candidateId: site.candidateId,
    buildKey, artifactId, variant, template: item.template };
}

export function approvedPlaytestContract(template: Template, contract: PlaytestHeader['contract']) {
  return contract.checkpointInPlace === true && contract.checkpointTakeover === true &&
    (template === 'pointer' ? contract.stateVersion === 'pointer-save-v1' && contract.pointers && contract.storage
      : contract.stateVersion === 'counter-v1' && !contract.pointers && !contract.storage);
}
