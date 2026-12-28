import { createGame } from './App';
import { mountLevel } from './mount';
import RigidPair, { validState } from './RigidPair';

export function start(ctx: Parameters<ReturnType<typeof createGame>>[0]) {
  return mountLevel<RigidPair>(ctx, level => createGame(level)({
    ...ctx,
    scene: {
      writeback(write, state) {
        const { left, right } = level.sample();
        write(s => s.left, left);
        if (state.trackRight) write(s => s.right, right);
      },
      observe: () => level.sample(),
      settled: () => level.settled(),
      validate: validState,
      present: (state, native) => level.present(state, native),
      takeover: 'rebuild',
      rebuild: (state, native) => level.rebuild(state, native),
    },
  }));
}
