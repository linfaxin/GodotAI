# Playtest Jump

Use the arrow keys and Space. Record a first jump and a second Space press while airborne. Save the archive. Change `allowDoubleJump` in Player.ts and validate the candidate with the same recorded actions. The candidate should reach the marked height and preserve the earlier physics and checkpoint behavior.

The authoritative gameplay state is committed in JumpStore. Keep gameplay mutations inside the controlled fixed step and use stable keys for native observations. Playtest.ts implements the shared v1 contract directly in the project.
