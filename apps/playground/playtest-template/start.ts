import { NodePath, type Node } from 'godot';
import { createGame } from './App';
import { mountLevel } from './mount';
import type Player from './Player';

export async function start(ctx: Parameters<ReturnType<typeof createGame>>[0]) {
  return mountLevel<Node>(ctx, level => {
    const player = level.get_node(new NodePath('Player')) as unknown as Player;
    return createGame(player)({
      ...ctx,
      scene: {
        warmup: () => player.warmup(),
        connect: enqueue => player.onZoneEntered(() => enqueue('checkpoint-entered', 1)),
        observe: () => player.observe(),
        probes: [
          { path: '/root/PlaygroundEngineBootstrap/PlaytestJump/Player', property: 'position' },
          { path: '/root/PlaygroundEngineBootstrap/PlaytestJump/FallingBody', property: 'linear_velocity' },
        ],
      },
    });
  });
}
