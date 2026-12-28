import * as React from 'react';
import { createGameStore, renderGame, Text } from '@godot-js/react/game';
import MovingPlatform, { initial } from './MovingPlatform';

const { bindStore, useStore } = createGameStore(initial);
const trackSteps = 80;
const actions = { jump: ['Space', 'Gamepad0.Button0'] } as const;

export function createGame(level: MovingPlatform) {
  function Game() {
    const pose = useStore(state => state);
    React.useLayoutEffect(() => level.showPose(pose), [pose]);
    return <Text x={24} y={24} text={`${actions.jump[0].replace(/^Key/, '')}  Start / jump off the moving platform`} />;
  }

  return renderGame(Game, {
    bindStore,
    stateVersion: 'moving-platform-v1',
    actions,
    tick({ step, delta, input, read }) {
      const { rider } = read();
      const jump = rider.contact && input.edges.some(edge => edge.action === 'jump' && edge.pressed);
      const vx = rider.contact ? 0 : rider.vx;
      const vy = jump ? -240 : Math.min(720, rider.vy + 980 * delta);
      const phase = step % (2 * trackSteps);
      const x = initial.platform.x + 2 * Math.min(phase, 2 * trackSteps - phase);
      level.move(vx, vy, x);
    },
    assertions: {
      inheritsVelocity: { kind: 'target', test: s => s.rider.contact === null && s.rider.vx !== 0 },
    },
  });
}
