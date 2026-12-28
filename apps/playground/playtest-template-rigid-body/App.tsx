import * as React from 'react';
import { createGameStore, renderGame, Text } from '@godot-js/react/game';
import RigidPair, { initial } from './RigidPair';

const { bindStore } = createGameStore(initial);
const actions = {
  arm: ['Space', 'Gamepad0.Button0'],
  launch: ['ArrowRight', 'Gamepad0.Button15'],
  'right-binding': ['ArrowDown', 'Gamepad0.Button13'],
} as const;
const key = (action: keyof typeof actions) => actions[action][0].replace(/^Key/, '').replace(/^Arrow(.+)$/, '$1 arrow');

function Hint() {
  return <Text x={24} y={24} text={`${key('arm')} · Arm     ${key('launch')} · Push\n${key('right-binding')} · Toggle tracking of the right body`} />;
}

export function createGame(level: RigidPair) {
  return renderGame(Hint, {
    bindStore,
    stateVersion: 'rigid-pair-v2',
    actions,
    tick({ input, read, commitChange }) {
      let { phase, trackRight } = read();
      for (const edge of input.edges) {
        if (!edge.pressed) continue;
        if (edge.action === 'arm' && phase === 'ready') phase = 'armed';
        if (edge.action === 'launch' && phase === 'armed') {
          level.launch(290);
          phase = 'moving';
        }
        if (edge.action === 'right-binding' && phase === 'moving') trackRight = !trackRight;
      }
      commitChange('controls', draft => {
        draft.phase = phase;
        draft.trackRight = trackRight;
      });
    },
    assertions: {
      collision: { kind: 'target', test: (s, native) =>
        s.phase === 'moving' && (native.right as { vx: number }).vx > 1 },
    },
  });
}
