import { createGame } from './App';
import type JointRig from './JointRig';
import { mountLevel } from './mount';

export function start(ctx: Parameters<ReturnType<typeof createGame>>[0]) {
  return mountLevel<JointRig>(ctx, level => createGame(level)({
    ...ctx,
    scene: {
      observe: () => level.sample(),
      settled: () => level.settled(),
      validate: state => state.phase === 'ready' || state.phase === 'latched' || state.phase === 'moving',
      present: (state, native) => level.present(state, native),
      rebuild: (state, native) => level.rebuild(state, native),
      takeover: level.activeCheckpoints ? 'rebuild' : undefined,
    },
  }));
}
