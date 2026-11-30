import type { BrowserArtifact } from '@godot-js/engine/browser/protocol';
import type { ReleaseFacts } from '@godot-js/engine/release-assets';
import type { ArtifactSetManifest } from '@godot-js/engine/artifact-set';
import { verifyPlaytestHeader, type PlaytestHeader } from '@godot-js/engine/playtest/archive';
import { prepareBrowserArtifact } from './prepare-artifact.js';

/** Reconstruct the compiled input using an independently prepared preview release. */
export async function prepareArchivedPlaytest(
  header: PlaytestHeader,
  target: ReleaseFacts,
  loadPack: (sha256: string) => Promise<Uint8Array>,
  generation = crypto.randomUUID(),
): Promise<BrowserArtifact> {
  verifyPlaytestHeader(header);
  if (header.releaseId !== target.releaseId || header.descriptorHash !== target.descriptorSha256
    || header.buildKey !== header.compiled.buildKey || header.artifactId !== header.compiled.artifactId)
    throw Error('Playtest archive and preview build identities differ');
  if (!header.artifactSet && (header.packs.length !== 1 || header.packs[0] !== header.compiled.packSha256))
    throw Error('Playtest pack list differs from the compiled pack');
  const packs = new Map<string, Uint8Array>();
  for (const hash of header.packs) {
    packs.set(hash, (await loadPack(hash)).slice());
  }
  const output = header.artifactSet ? {
    variant: 'pack-set' as const,
    artifactSet: { schemaVersion: 1 as const, manifest: header.artifactSet as unknown as ArtifactSetManifest, packs },
    manifest: header.compiled,
  } : { variant: 'single-pack' as const, pack: packs.get(header.packs[0])!, manifest: header.compiled };
  return prepareBrowserArtifact({ output, revision: header.sourceRevision, generation, target });
}
