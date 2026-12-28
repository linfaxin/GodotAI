# Playtest Jump

Record a jump with Space, release it, then press Space again about ten physics steps later while airborne. The arrow keys move the player. On the first jump the yellow body falls through the checkpoint. The score increases twelve steps after takeoff.

Save the original recording. In `src/App.tsx`, change `allowDoubleJump` from `false` to `true` and run candidate verification against the same inputs. Choose `reachedTarget` and preserve the prefix through the step just before the second press. The first difference should occur at that press. The HUD should show two jumps and the player should reach the target line. The checkpoint and reward should match the original run.

With double jump enabled, landing restores one air jump. Repeat the two presses after landing. The HUD should show four jumps, with the same score as after the first pair.

To move the jump target, change only the **y** coordinate of Goal's `position` in `main.tscn` (default 160). Keep both local endpoints at y = 0 and the horizontal line under the same parent as Player. Restart the preview and record a new run. The caption follows the line, and the target is reached when the player center rises strictly above it. Try y = 184 to make a single jump sufficient.

Edit controls, rules, HUD and assertions together in `src/App.tsx`. Keep the shared Driver. The scene entry in `src/start.ts` connects the zone signal and the two native probes. In `tick`, the project’s `checkpointEntries()` function counts zone entries reported by the previous physics step. In `src/Player.ts`, warmup waits for a stable floor contact before step zero. Verify changes by replaying from the start. A saved checkpoint assertion records progress through the zone, but cannot rebuild the running rigid-body simulation.
