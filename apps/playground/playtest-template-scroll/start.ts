import { startGame } from './App';
import { mountLevel } from './mount';
import ScrollDemo, { validState } from './ScrollDemo';

export function start(ctx: Parameters<typeof startGame>[0]) {
  return mountLevel<ScrollDemo>(ctx, level => startGame({
    ...ctx,
    scene: {
      scroll: {
        effect: 'viewport-scroll',
        select: state => state[state.active],
        bindingKey: state => state.active + '-' + state.revision,
        viewport: level.scrollPort(),
      },
      observe: () => ({ offset: level.readOffset() }),
      validate: validState,
      present: (state, native) => level.check(state, native),
    },
  }));
}
