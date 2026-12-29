# Playtest Jump

Record a jump with Space, release it, then press Space again about ten physics steps later while airborne. The arrow keys move the player. On the first jump the yellow body falls through the checkpoint. The score increases twelve steps after takeoff.

Save the original recording and find the step of the second jump press in its input history. In `src/App.tsx`, change `allowDoubleJump` from `false` to `true`. Verify the same inputs in **Repair** (`repair`) mode with the `reachedTarget` assertion. Preserve through the step just before the second press.

For a second press at step 14, preserve through 13 and paste this into the repair checks field. Replace 14 with the actual step from your recording.

```json
[{"at":14,"field":"/store/jumps","equals":2}]
```

The first difference should occur at that press. Check the preview to confirm that the HUD shows two jumps and the player reaches the target line. The checkpoint and reward should match the original run.

With double jump enabled, landing restores one air jump. Repeat the two presses after landing. The HUD should show four jumps, with the same score as after the first pair.

To move the jump target, change only the **y** coordinate of Goal's `position` in `main.tscn` (default 160). Keep both local endpoints at y = 0 and the horizontal line under the same parent as Player. Restart the preview and record a new run. The caption follows the line, and the target is reached when the player center rises strictly above it. Try y = 184 to make a single jump sufficient.

Edit controls, rules, HUD and assertions together in `src/App.tsx`. Keep the shared Driver. The scene entry in `src/start.ts` connects the zone signal and the two native probes. In `tick`, the project’s `checkpointEntries()` function counts zone entries reported by the previous physics step. In `src/Player.ts`, warmup waits for a stable floor contact before step zero. Verify changes by replaying from the start. A saved checkpoint assertion records progress through the zone, but cannot rebuild the running rigid-body simulation.
