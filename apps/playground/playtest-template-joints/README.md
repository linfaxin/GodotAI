# Native joint Store playtest

Start recording and press Space to connect two frozen rigid bodies with a pin joint. Wait a few steps, then press the right arrow to release both bodies and apply an impulse to the left one. End recording. The right body moves through the joint.

The Store records the setup phase. The native observation records both transforms and velocities and the joint anchor. A latched frame can recreate the joint and restore the frozen poses in a fresh run. Continue the original input to verify the resulting motion. A moving frame can be browsed through the archived observations and requires input replay to restore the solver.
