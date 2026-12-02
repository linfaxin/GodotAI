import { PackedScene, ResourceLoader, type Node } from 'godot';
import type Counter from './Counter';

export type CounterHost = {
  emitProjectEvent(value: object): boolean;
  bindProjectCommand(handler: (value: object) => void): () => void;
};

export function mountCounter(mount: Node, host?: CounterHost) {
  const scene = ResourceLoader.load('res://counter.tscn') as PackedScene;
  const counter = scene.instantiate() as Counter;
  const unbind = host?.bindProjectCommand(value => { counter.playtest.command(value); });
  if (host) counter.publish = value => host.emitProjectEvent(value);
  mount.add_child(counter);
  return { counter, unbind };
}
