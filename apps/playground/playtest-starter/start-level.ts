import React from 'react';
import {
  createRoot, EngineNode, useGameStore, usePlaytestPresentation,
  type EngineEntryCapability, type EngineRoot, type EngineRuntimeHost,
} from '@godot-js/react/engine';
import { Label, NodePath, PackedScene, ResourceLoader, Vector2, type Node } from 'godot';
import type Player from './Player';

type PlaytestBinding = ReturnType<EngineRoot['bindPlaytest']>;

function Score({ player, binding }: { player: Player; binding: PlaytestBinding }) {
  const jumps = useGameStore(player.reader, state => state.jumps);
  const score = useGameStore(player.reader, state => state.score);
  usePlaytestPresentation(binding);
  return React.createElement(EngineNode<typeof Label>, {
    ctor: Label, native: { position: new Vector2(24, 48), text: `Jumps ${jumps} · Score ${score}` },
  });
}

export async function start({ mount, host, entry }: { mount: Node; host?: EngineRuntimeHost; entry?: EngineEntryCapability }) {
  const scene = (ResourceLoader.load('res://main.tscn') as PackedScene).instantiate();
  if (!scene) throw Error('Unable to instantiate the playtest level');
  const player = scene.get_node(new NodePath('Player')) as unknown as Player;
  const root = createRoot(mount, { entry, runtimeHost: host });
  const binding = root.bindPlaytest(player.reader, value => { player.playtest.command(value); });
  player.publish = value => binding.emit(value);
  player.presentReact = () => binding.present();
  mount.add_child(scene);
  root.render(React.createElement(Score, { player, binding }));
  await binding.ready;
  player.playtestRootReady = true;
  return async () => {
    binding.dispose();
    await root.shutdown();
  };
}
