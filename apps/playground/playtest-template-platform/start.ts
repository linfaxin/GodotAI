import type { NativeScene } from './scene';
import { mountLevel } from './mount';
import { createGame } from './App';
import MovingPlatform, { validState, checkPose } from './MovingPlatform';

export function start(ctx: Parameters<ReturnType<typeof createGame>>[0]) {
  return mountLevel<MovingPlatform>(ctx, level => {
    const scene: NativeScene<NonNullable<typeof ctx.scene>> = {
      afterSolve() {
        const { platform, rider } = level.sample();
        return { platform, rider };
      },
      observe: () => level.sample(),
      validate: validState,
      takeover: 'rebuild',
      rebuild: state => level.rebuild(state),
      present: checkPose,
    };
    return createGame(level)({ ...ctx, scene });
  });
}
