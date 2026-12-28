import { createGame } from './App';
import { mountLevel } from './mount';
import SavePointer, { matchesMarker, validState } from './SavePointer';

export function start(ctx: Parameters<ReturnType<typeof createGame>>[0]) {
  return mountLevel<SavePointer>(ctx, level => createGame(level)({
    ...ctx,
    scene: {
      takeover: 'in-place',
      apply: state => level.showMarker(state),
      observe: () => level.observe(),
      validate: validState,
      rebuild: (state, native) => matchesMarker(state, native.marker),
      present: (state, native) => {
        if (!matchesMarker(state, native?.marker)) throw Error('Pointer checkpoint marker differs');
        level.showMarker(state);
      },
    },
  }));
}
