import { mountLevel } from './mount';
import { createGame } from './App';
import MovingPlatform, { validState, checkPose } from './MovingPlatform';

export function start(ctx: Parameters<ReturnType<typeof createGame>>[0]) {
  return mountLevel<MovingPlatform>(ctx, level => createGame(level)({
    ...ctx,
    scene: {
      writeback(write) {
        const { platform, rider } = level.sample();
        write(s => s.platform, platform);
        write(s => s.rider, rider);
      },
      observe: () => level.sample(),
      validate: validState,
      takeover: 'rebuild',
      rebuild: state => level.rebuild(state),
      present: checkPose,
    },
  }));
}
