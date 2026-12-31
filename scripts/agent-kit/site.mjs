import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { prepareWorkerRelease } from '@godot-js/engine/browser/release-adapter';

// Shared with tools/play.mjs in the installed kit. Preparing a release checks
// the sealed pair and Worker ABI locally, without starting a server or fetching.
export async function validateSite(site) {
  const [descriptorBytes, siteManifestBytes] = await Promise.all([
    readFile(path.join(site, 'engine-release.json')),
    readFile(path.join(site, 'manifest.json')),
  ]);
  const release = JSON.parse(descriptorBytes);
  const manifest = JSON.parse(siteManifestBytes);
  const version = release.engine?.version;
  if (version !== '4.8.stable') throw Error('Expected Godot 4.8.stable, got ' + version);
  // The Worker adapter already requires Full/debug for GameProbe and Input Script.
  const abi = manifest.runtime?.abi;
  if (manifest.executionModel !== 'window' || manifest.runtime?.defaultPresentationBackend !== 'direct'
    || abi?.gameProbe !== 1 || abi.inputScript !== 1 || release.artifactReceiptVersion !== 2)
    throw Error('Expected Full/debug Worker Direct with GameProbe 1, Input Script 1 and artifact receipts v2');

  const origin = 'http://127.0.0.1';
  const { facts } = await prepareWorkerRelease({
    descriptorBytes, siteManifestBytes, presentationBackend: 'direct',
    previewBaseUrl: origin, allowedOrigins: [origin], cachePolicy: 'revalidate',
  });
  // The Worker loader checks executable assets. The compiler also needs the
  // SDK, including the hidden vendor and runtime modules.
  for (const [name, asset] of Object.entries(release.payloads)) {
    const entry = manifest.payloads[name];
    if (entry?.sha256 !== asset.sha256 || entry.bytes !== asset.bytes)
      throw Error('Site does not match engine-release.json for ' + name);
  }
  return { manifest, release, facts };
}
