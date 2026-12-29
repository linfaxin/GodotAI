import { build } from 'esbuild';
import path from 'node:path';

// React loads CJS in Godot. Bundle only the project-side ESM dependency,
// keeping the controller and its Store constructor in the same module.
export async function gameRuntimeOutput(sdk) {
  const result = await build({
    absWorkingDir: sdk,
    stdin: {
      resolveDir: sdk,
      contents: `export {
        ControlledPlaytestStore, PlaytestController, PLAYTEST_GROUP,
        PLAYTEST_TICK_RATE, requireSynchronous, MAX_PLAYTEST_ACTIONS, MAX_PLAYTEST_ASSERTIONS,
        validPlaytestIdentifier, validPlaytestAssertionKind
      } from '@godot-js/engine/playtest/game';
      export { bindPlaytestScroll } from '@godot-js/engine/playtest/scroll';`,
    },
    outfile: path.join(sdk, 'dist/internal/game-runtime.js'),
    bundle: true,
    // This private dependency travels in every project's shared vendor.
    minify: true,
    platform: 'neutral',
    format: 'cjs',
    target: 'es2022',
    write: false,
  });
  return result.outputFiles[0];
}
