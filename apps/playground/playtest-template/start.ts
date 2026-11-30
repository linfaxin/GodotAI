import { NodePath, PackedScene, ResourceLoader, type Node } from 'godot';
import type Player from './Player';

type Host = {
  emitProjectEvent(value: object): boolean;
  bindProjectCommand(handler: (value: object) => void): () => void;
};

export function start({ mount, host }: { mount: Node; host: Host }) {
  const scene = (ResourceLoader.load('res://main.tscn') as PackedScene).instantiate();
  if (!scene) throw Error('Unable to instantiate the playtest level');
  mount.add_child(scene);
  const player = scene.get_node(new NodePath('Player')) as unknown as Player;
  player.publish = message => host.emitProjectEvent(message);
  return host.bindProjectCommand(value => { player.playtest.command(value); });
}
