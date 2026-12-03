import React from 'react';
import { createRoot, useGameStore, usePlaytestPresentation, type EngineEntryCapability, type EngineRoot, type EngineRuntimeHost } from '@godot-js/react/engine';
import type { Node } from 'godot';
import App from './App';
import { mountCounter } from './mount-counter';
import type Counter from './Counter';

type PlaytestBinding = ReturnType<EngineRoot['bindPlaytest']>;

function Screen({ counter, binding }: { counter: Counter; binding: PlaytestBinding }) {
  const count = useGameStore(counter.reader, state => state.count);
  usePlaytestPresentation(binding);
  return React.createElement(App, { count });
}

export async function start(ctx: { mount: Node; host?: EngineRuntimeHost; entry?: EngineEntryCapability }) {
  const root = createRoot(ctx.mount, { entry: ctx.entry, runtimeHost: ctx.host });
  const counter = mountCounter(ctx.mount);
  const binding = root.bindPlaytest(counter.reader, value => { counter.playtest.command(value); });
  counter.publish = value => binding.emit(value);
  counter.present = () => binding.present();
  root.render(React.createElement(Screen, { counter, binding }));
  await binding.ready;
  counter.playtest.ready({ pause: false });
  return async () => {
    binding.dispose();
    await root.shutdown();
  };
}
