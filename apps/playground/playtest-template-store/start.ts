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
    return createGame(player, goal.position.y)({
      ...ctx,
      scene: {
        apply: state => player.present(state),
        observe: () => player.observe(),
        validate: validState,
        takeover: 'rebuild',
        rebuild: state => player.rebuildBody(state.body),
        present: (state, native) => player.presentFrame(state, native),
      },
    });
  });
}
