import { createGame } from './App';
import type JoltRig from './JoltRig';
import { mountLevel } from './mount';

export function start(ctx: Parameters<ReturnType<typeof createGame>>[0]) {
  return mountLevel<JoltRig>(ctx, level => createGame(level)({
    ...ctx,
    scene: {
      observe: state => level.sample(state.phase),
      settled: state => level.settled(state),
      validate: state => state.phase === 'ready' || state.phase === 'latched' || state.phase === 'moving',
      present: (state, native) => level.present(state, native),
      rebuild: (state, native) => level.rebuild(state, native),
      takeover: level.solverAvailable ? 'rebuild' : undefined,
    },
  }));
}
