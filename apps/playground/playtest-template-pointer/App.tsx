import * as React from 'react';
import { createGameStore, renderGame, Text } from '@godot-js/react/game';
import type SavePointer from './SavePointer';

export function createGame(level: SavePointer) {
  const { bindStore, useStore } = createGameStore(storage => ({
    ...level.initial, count: Number(storage.slot ?? 0),
  }));

  function HUD() {
    const count = useStore(state => state.count);
    return <Text x={22} y={20} text={`Click or drag · saved ${count}\nLeft adds two · right adds one`} />;
  }

  return renderGame(HUD, {
    bindStore,
    stateVersion: 'pointer-save-v1',
    actions: {},
    pointers: true,
    storage: { slot: 0 },
    tick({ pointerEvents, read, readStorage, writeStorage, commitChange }) {
      let { count, x, y } = read();
      for (const event of pointerEvents()) {
        if (event.phase === 'cancel') continue;
        x = event.x;
        y = event.y;
        if (event.phase === 'up') {
          const saved = Number(readStorage('slot') ?? 0);
          count = saved + (event.x >= 0.5 ? 1 : 2);
          writeStorage('slot', count);
        }
      }
      commitChange('replace', draft => {
        draft.count = count;
        draft.x = x;
        draft.y = y;
      });
    },
    assertions: {
      saved: { kind: 'target', test: state => state.count > 0 },
    },
  });
}
