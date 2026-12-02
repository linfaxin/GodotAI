import { PackedScene, ResourceLoader, type Node } from 'godot';
import type Counter from './Counter';

export function mountCounter(mount: Node) {
  const scene = ResourceLoader.load('res://counter.tscn') as PackedScene;
  const counter = scene.instantiate() as Counter;
  mount.add_child(counter);
  return counter;
}
