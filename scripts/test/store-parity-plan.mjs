import assert from 'node:assert/strict';
import { PLAYTEST_JOLT_PATCH } from '../release/patch-playtest-jolt.mjs';
import { PLAYTEST_PHYSICS_2D_PATCH } from '../release/patch-playtest-physics-2d.mjs';

export function validateStoreTarget(lane, suite, manifest, release) {
  const full = lane === 'full' || lane === 'packed';
  const optIn = lane === '2d-playtest';
  assert(['full', 'packed', '2d', '2d-playtest'].includes(lane), 'Unknown Store lane');
  assert(['release', 'physics', 'performance', 'extended'].includes(suite), 'Unknown Store suite');
  assert(suite === 'release' || lane === 'full' || optIn, 'Specialized suites require a playable site');
  assert.equal(manifest.runtimeProfile, full ? 'full-engine-v1' : 'engine-2d-v1');
  assert.equal(manifest.engineTarget, full ? 'template_debug' : 'template_release');
  assert.equal(manifest.runtime?.executionBackend, 'worker');
  assert.equal(manifest.runtime.defaultPresentationBackend, 'direct');
  const abi = manifest.runtime.abi;
  assert.equal(abi.playtest, optIn ? 1 : undefined, 'Use distinct Full, default 2D and --playtest sites');
  if (full) {
    assert.equal(abi.gameProbe, 1, 'Full/debug GameProbe is required');
    assert.equal(abi.inputScript, 1, 'Full/debug Input Script is required');
  } else {
    assert.equal(abi.gameProbe, undefined, '2D release must not advertise Full/debug GameProbe');
    assert.equal(abi.inputScript, undefined, '2D release must not advertise Full/debug Input Script');
  }
  assert.deepEqual(release.runtimeAbi, abi, 'Manifest and engine ABI differ');
  const patches = new Set(release.build?.engineRecipe?.patches?.map(entry => entry.patchId));
  const solver2d = patches.has(PLAYTEST_PHYSICS_2D_PATCH);
  const jolt = patches.has(PLAYTEST_JOLT_PATCH);
  assert(!jolt || full && solver2d, 'Jolt requires a Full experimental physics build');
  assert(!solver2d || lane !== '2d', 'Default 2D cannot advertise a restore solver');
  return { profile: manifest.runtimeProfile, target: manifest.engineTarget, backend: 'worker', presentation: 'direct',
    archive: full || optIn, solver2d, jolt };
}

/** Each item runs against the sealed site. Packed and demo checks have non-browser runners. */
export function storeBrowserPlan(lane, suite, { solver2d, jolt }) {
  const entries = [];
  const add = (name, script, ...args) => entries.push({name, script: 'browser-playtest-' + script + '.mjs', args});
  if (suite === 'extended') {
    for (const name of ['replay-control', 'replay-rate', 'continue', 'cli-branch', 'archive-snapshot',
      'long-running', 'cli-extract']) add(name, name + '-test');
    if (lane === '2d-playtest') add('cli-hit-unavailable', 'cli-hit-test', '--expect-unavailable');
    else add('cli-hit', 'cli-hit-test');
    add('archive-version', 'archive-version-test');
  } else if (suite === 'physics') {
    add('store-jump', 'store-test');
    add('moving-platform', 'platform-test');
    add('scroll', 'scroll-test');
    add('rigid-pair', 'rigid-body-test');
    if (solver2d) add('joint-solver', 'joints-test');
    else add('joint-replay', 'joints-test', '--without-solver');
    if (jolt) add('jolt-solver', 'joints-test', '--jolt');
  } else if (suite === 'performance') {
    add('view-native', 'view-test', '--benchmark', '--native');
    add('view-react', 'view-test', '--benchmark');
  } else if (lane === '2d') {
    add('reject-uncontrolled', 'pointer-test', '--expect-unavailable');
  } else if (lane !== 'packed') {
    if (lane === 'full') add('live-store', 'live');
    add('native', 'react-test', '--native');
    add('react', 'react-test');
    add('pointer', 'pointer-test');
    add('player-pointer', 'player-test', '--pointer', '--review');
    add('view-native', 'view-test', '--native');
    add('view-react', 'view-test');
    add('checkpoint-seek', 'checkpoint-seek-test');
    add('history-enabled', 'live-capture-test', '--rolling', '--capture-state');
    add('history-disabled', 'live-capture-test', '--disable-capture-history', '--stop-capture');
    if (lane === 'full') {
      add('render-evidence', 'render-evidence-test');
      add('store-history', 'store-history-test');
      add('detailed-history', 'detailed-history-test');
    } else add('2d-playtest', 'online-test', '--project-versions');
  }
  return entries;
}

/** The 2D shell still ships editable starter projects. A template alone cannot authorize recording. */
export function validateStorePayloads(target, declared, actual) {
  assert(!declared['playtest/native-template.json'] && !actual['playtest/native-template.json'],
    'The native controller fixture must stay out of authored templates');
  const templates = ['template', 'counter-template', 'jsx-template', 'pointer-template', 'store-template',
    'platform-template', 'scroll-template', 'rigid-body-template', 'joint-template'];
  if (target.profile === 'full-engine-v1') templates.push('jolt-template');
  else assert(!declared['playtest/jolt-template.json'] && !actual['playtest/jolt-template.json'],
    'A 2D site cannot ship a Jolt project');
  for (const name of templates.map(name => 'playtest/' + name + '.json').concat('main.js', 'playtest-archive.worker.js', 'playtest-sqlite.wasm')) {
    assert(actual[name], 'Missing Store asset ' + name);
    assert.deepEqual(actual[name], declared[name], 'Unsealed Store asset ' + name);
  }
  for (const name of ['preview-playtest.html', 'preview-playtest.js']) {
    assert.equal(Object.hasOwn(actual, name), target.archive, 'Unexpected archive preview asset ' + name);
    assert.deepEqual(actual[name], declared[name], 'Unsealed archive preview asset ' + name);
  }
  return templates;
}

export function requireFullResults(full, release) {
  assert.equal(full.status, 'passed', 'Full/debug checks must pass before exporting archives');
  assert.equal(full.lane, 'full');
  assert.equal(full.suite, 'release', 'Packed requires the functional Full suite');
  assert.deepEqual(full.release, release, 'Full/debug archives must use this candidate');
  const expected = storeBrowserPlan('full', 'release', full.target);
  assert.deepEqual(full.plan, expected, 'Full/debug plan changed since validation');
  for (const {name} of expected) {
    const checks = full.checks.filter(check => check.name === name);
    const [check] = checks;
    assert(checks.length === 1 && check.ok === true && check.exitCode === 0
      && check.skipped !== true && check.executed !== false && check.signal == null, 'Missing successful Full check ' + name);
    if (full.schemaVersion === 2) {
      assert(check.skipped === false && check.executed === true && check.expectedExit === 0 && check.signal === null);
      assert.equal(check.candidateId, release.candidateId);
      assert.equal(check.batchId, full.batchId);
    }
  }
}
