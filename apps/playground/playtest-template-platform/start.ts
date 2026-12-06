import { PackedScene, ResourceLoader, type Node } from 'godot';
import type { PlaytestEntry } from './Playtest';
import type MovingPlatform from './MovingPlatform';

export function start({ mount, entry }: { mount: Node; entry?: PlaytestEntry }) {
  const scene = ResourceLoader.load('res://main.tscn') as PackedScene;
  const platform = scene.instantiate() as unknown as MovingPlatform;
  const channel = entry?.bindPlaytest?.(value => { platform.playtest.command(value); });
  if (channel) platform.publish = value => channel.emit(value);
  mount.add_child(platform);
  platform.playtest.ready({ pause: !!channel });
  channel?.ready();
  return () => channel?.dispose();
}
