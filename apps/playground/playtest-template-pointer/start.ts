import { PackedScene, ResourceLoader, type Node } from 'godot';
import type { PlaytestEntry } from './Playtest';
import type SavePointer from './SavePointer';

export function start({ mount, entry }: { mount: Node; entry?: PlaytestEntry }) {
  const scene = ResourceLoader.load('res://main.tscn') as PackedScene;
  const game = scene.instantiate() as unknown as SavePointer;
  const channel = entry?.bindPlaytest?.(value => { game.playtest.command(value); });
  if (channel) game.publish = value => channel.emit(value);
  mount.add_child(game);
  game.playtest.ready({ pause: !!channel });
  channel?.ready();
  return () => channel?.dispose();
}
