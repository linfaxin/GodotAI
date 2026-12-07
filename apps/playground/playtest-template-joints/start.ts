import { PackedScene, ResourceLoader, type Node } from 'godot';
import type JointRig from './JointRig';
import type { PlaytestEntry } from './Playtest';

export function start({ mount, entry }: { mount: Node; entry?: PlaytestEntry }) {
  const scene = ResourceLoader.load('res://main.tscn') as PackedScene;
  const rig = scene.instantiate() as unknown as JointRig;
  const channel = entry?.bindPlaytest?.(value => { rig.playtest.command(value); });
  if (channel) rig.publish = value => channel.emit(value);
  mount.add_child(rig);
  rig.playtest.ready({ pause: !!channel });
  channel?.ready();
  return () => channel?.dispose();
}
