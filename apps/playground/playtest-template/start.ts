import type { NativeScene } from './scene';
import { NodePath, type Node } from 'godot';
import { createGame } from './App';
import { mountLevel } from './mount';
import type Player from './Player';

export async function start(ctx: Parameters<ReturnType<typeof createGame>>[0]) {
  return mountLevel<Node>(ctx, level => {
    const player = level.get_node(new NodePath('Player')) as unknown as Player;
    const scene: NativeScene<NonNullable<typeof ctx.scene>> = {
      warmup: () => player.warmup(),
      contact: { name: 'checkpoint-entered', listen: notify => player.onZoneEntered(notify) },
      observe: () => player.observe(),
      probes: [
        { path: '/root/PlaygroundEngineBootstrap/PlaytestJump/Player', property: 'position' },
        { path: '/root/PlaygroundEngineBootstrap/PlaytestJump/FallingBody', property: 'linear_velocity' },
      ],
    };
    function checkpointEntries() {
      const count = scene.contact?.count;
      if (count === undefined) throw Error('Checkpoint entries require tick');
      return count;
    }
    return createGame(player, checkpointEntries)({ ...ctx, scene });
  });
}
