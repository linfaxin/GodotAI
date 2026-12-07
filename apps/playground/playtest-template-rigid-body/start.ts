import { PackedScene, ResourceLoader, type Node } from 'godot';
import type { PlaytestEntry } from './Playtest';
import type RigidPair from './RigidPair';

export function start({ mount, entry }: { mount: Node; entry?: PlaytestEntry }) {
  const scene = ResourceLoader.load('res://main.tscn') as PackedScene;
  const pair = scene.instantiate() as unknown as RigidPair;
  const channel = entry?.bindPlaytest?.(value => { pair.playtest.command(value); });
  if (channel) pair.publish = value => channel.emit(value);
  mount.add_child(pair);
  pair.playtest.ready({ pause: !!channel });
  channel?.ready();
  return () => channel?.dispose();
}
