import type { NativeScene } from './scene';
import { createGame } from './App';
import { mountLevel } from './mount';
import RigidPair, { validState } from './RigidPair';

export function start(ctx: Parameters<ReturnType<typeof createGame>>[0]) {
  return mountLevel<RigidPair>(ctx, level => {
    const scene: NativeScene<NonNullable<typeof ctx.scene>> = {
      afterSolve(state) {
        const { left, right } = level.sample();
        return state.trackRight ? { left, right } : { left };
      },
      observe: () => level.sample(),
      settled: () => level.settled(),
      validate: validState,
      present: (state, native) => level.present(state, native),
      takeover: 'rebuild',
      rebuild: (state, native) => level.rebuild(state, native),
    };
    return createGame(level)({ ...ctx, scene });
  });
}
