import { PackedScene, ResourceLoader, type Node } from 'godot';
import type { PlaytestEntry } from './Playtest';
import type ScrollDemo from './ScrollDemo';

export function start({ mount, entry }: { mount: Node; entry?: PlaytestEntry }) {
  const scene = ResourceLoader.load('res://main.tscn') as PackedScene;
  const demo = scene.instantiate() as unknown as ScrollDemo;
  const channel = entry?.bindPlaytest?.(value => { demo.playtest.command(value); });
  if (channel) demo.publish = value => channel.emit(value);
  mount.add_child(demo);
  demo.playtest.ready({ pause: !!channel });
  channel?.ready();
  return () => channel?.dispose();
}
