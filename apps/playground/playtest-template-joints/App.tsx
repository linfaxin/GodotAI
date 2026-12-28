import * as React from 'react';
import { createGameStore, renderGame, Text } from '@godot-js/react/game';
import type JointRig from './JointRig';
import type { RigSample, RigState } from './JointRig';

const { bindStore } = createGameStore<RigState>({ phase: 'ready' });
const actions = { latch: ['Space', 'Gamepad0.Button0'], push: ['ArrowRight', 'Gamepad0.Button15'] } as const;
const key = (action: keyof typeof actions) => actions[action][0].replace(/^Key/, '').replace(/^Arrow(.+)$/, '$1 arrow');

function Game() {
  return <Text x={24} y={24} text={`${key('latch')} · Connect the pin joint\n${key('push')} · Release and push`} />;
}

export function createGame(level: JointRig) {
  return renderGame(Game, {
    bindStore,
    stateVersion: 'joint-rig-v1',
    actions,
    tick({ input, read, commitChange }) {
      let { phase } = read();
      for (const edge of input.edges) {
        if (!edge.pressed) continue;
        if (edge.action === 'latch' && phase === 'ready') {
          level.latch();
          phase = 'latched';
        } else if (edge.action === 'push' && phase === 'latched') {
          level.push(-175);
          phase = 'moving';
        }
      }
      if (phase !== read().phase) commitChange('phase', draft => { draft.phase = phase; });
    },
    assertions: {
      connected: { kind: 'checkpoint', test: (_, native) => !!native.pin },
      driven: { kind: 'target', test: (s, native) =>
        s.phase === 'moving' && Math.abs((native as RigSample).right.y - 180) > 5 },
    },
  });
}
