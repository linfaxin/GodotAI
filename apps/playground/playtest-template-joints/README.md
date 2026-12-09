# Pin joint and contact checkpoints

Press Space to connect the pin joint. Press Right to unfreeze both connected bodies and send the third body onto the floor.

The Store records the setup phase. The native snapshot records poses and the GodotPhysics2D state needed by the next solve, including pin anchors and accumulated joint and contact impulses. Open an active frame, restore it, and continue to verify the remaining inputs. A standalone clip can start at a frame with both a loaded joint and an active contact.

`PhysicsCheckpoint2D.ts` wraps the native calls. Pass the bodies and joints in stable order, including static bodies they contact. Recreate the scene topology and body modes before installing a checkpoint. The native hook runs in the threadless Web playtest runtime with GodotPhysics2D. Builds without the hook can reconstruct the frozen latch and replay the input prefix for moving frames.
