import React from 'react';
import { createRoot, type EngineEntryCapability, type EngineRuntimeHost } from '@godot-js/react/engine';
import type { Node } from 'godot';
import App from './App';
import { mountCounter } from './mount-counter';
import type Counter from './Counter';

function Screen({ counter }: { counter: Counter }) {
  const count = React.useSyncExternalStore(counter.subscribe, counter.getCount);
  return React.createElement(App, { count });
}

export function start(ctx: { mount: Node; host?: EngineRuntimeHost; entry?: EngineEntryCapability }) {
  const root = createRoot(ctx.mount, { entry: ctx.entry, runtimeHost: ctx.host });
  const { counter, unbind } = mountCounter(ctx.mount, ctx.host);
  root.render(React.createElement(Screen, { counter }));
  return async () => {
    unbind?.();
    await root.shutdown();
  };
}
