import * as React from 'react';
import { createGameStore, renderGame, Text } from '@godot-js/react/game';
import type { ScrollState } from './ScrollDemo';

const { bindStore, useStore } = createGameStore<ScrollState>({
  active: 'first', revision: 0, first: { x: 0, y: 0 }, second: { x: 0, y: 0 },
});

const actions = { 'switch-pane': ['Space', 'Gamepad0.Button0'] } as const;

function HUD() {
  const active = useStore(s => s.active);
  return <>
    <Text x={24} y={12} text={active === 'first' ? 'Pane A' : 'Pane B'} />
    <Text x={24} y={36} text={`Scroll the map with the wheel or scroll bars. ${actions['switch-pane'][0].replace(/^Key/, '')} switches panes.`} />
  </>;
}

export const startGame = renderGame(HUD, {
  bindStore,
  stateVersion: 'scroll-v1',
  actions,
  tick({ input, commitChange }) {
    for (const edge of input.edges) {
      if (!edge.pressed) continue;
      commitChange('switch-pane', draft => {
        draft.active = draft.active === 'first' ? 'second' : 'first';
        draft.revision++;
      });
    }
  },
  assertions: {
    scrolled: { kind: 'target', test: s => s[s.active].x !== 0 || s[s.active].y !== 0 },
  },
});
