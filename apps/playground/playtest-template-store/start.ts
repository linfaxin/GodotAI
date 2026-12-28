import type { NativeScene } from './scene';
import { Line2D, NodePath, type Node } from 'godot';
import { mountLevel } from './mount';
import { createGame } from './App';
import Player, { validState } from './Player';

export function start(ctx: Parameters<ReturnType<typeof createGame>>[0]) {
  return mountLevel<Node>(ctx, level => {
    const player = level.get_node(new NodePath('Player')) as unknown as Player;
    const goal = level.get_node(new NodePath('Goal'));
    if (!(goal instanceof Line2D) || !Number.isFinite(goal.position.y))
      throw Error('Expected Goal to be a Line2D with a finite position.y');
    const scene: NativeScene<NonNullable<typeof ctx.scene>> = {
      contact: { name: 'checkpoint-entered', inside: state => state.zoneInside },
      motion: { key: 'body' },
      apply: state => player.present(state),
      observe: () => player.observe(),
      validate: validState,
      takeover: 'rebuild',
      rebuild: state => player.rebuildBody(state.body),
      present: (state, native) => player.presentFrame(state, native),
    };
    const drop: Player['drop'] = (previous, delta) => {
      const run = scene.motion?.run;
      if (!run) throw Error('Drop requires tick');
      return run(previous, () => player.drop(previous, delta));
    };
    function checkpointEntries() {
      const count = scene.contact?.count;
      if (count === undefined) throw Error('Checkpoint entries require tick');
      return count;
    }
    return createGame(player, goal.position.y, drop, checkpointEntries)({ ...ctx, scene });
  });
}
