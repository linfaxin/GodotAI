import { NodePath, type Node } from 'godot';
import { mountLevel } from './mount';
import { createGame } from './App';
import Player, { validState } from './Player';

export function start(ctx: Parameters<ReturnType<typeof createGame>>[0]) {
  return mountLevel<Node>(ctx, level => {
    const player = level.get_node(new NodePath('Player')) as unknown as Player;
    return createGame(player)({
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
