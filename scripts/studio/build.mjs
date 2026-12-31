// Private Studio child. No browser, live run or recording is needed to build.
import { validateSite } from '../agent-kit/site.mjs';
import { compileStudioGame } from '../playtest-archive.mjs';
import { storeBuild } from './engine.mjs';

const [site, builds] = process.argv.slice(2);
const { manifest, facts } = await validateSite(site);
const { header: { compiled, packs }, source, loadPack } = await compileStudioGame(site);
// Match the stable part of playtestCLI.open. The page supplies its own origin.
const { releaseId, candidateId, descriptorSha256: descriptorHash, engineProfile } = facts;
const releaseContext = { engineProfile, engineReleaseId: releaseId, descriptorHash, candidateId,
  demoDescriptorHash: manifest.payloads['demo-release.json'].sha256,
  ...(manifest.publicAssets === true ? { publicAssets: true } : {}) };
const header = { releaseId, candidateId, descriptorHash, sourceRevision: 0, packs,
  buildKey: compiled.buildKey, artifactId: compiled.artifactId, compiled: { ...compiled, releaseContext } };
console.log(JSON.stringify(storeBuild(builds, header, source, loadPack(packs[0]))));
