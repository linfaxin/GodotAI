import * as React from 'react';
import { createGameStore, renderGame, Text } from '@godot-js/react/game';
import Player, { newRound } from './Player';

const { bindStore, useStore } = createGameStore(newRound());

const actions = {
  left: ['ArrowLeft', 'Gamepad0.Button14'],
  right: ['ArrowRight', 'Gamepad0.Button15'],
  jump: ['Space', 'Gamepad0.Button0'],
  restart: ['KeyR'],
} as const;
const key = (action: keyof typeof actions) => actions[action][0].replace(/^(Arrow|Key)/, '');

function HUD({ targetY }: { targetY: number }) {
  const jumps = useStore(s => s.jumps);
  const score = useStore(s => s.score);
  return <>
    <Text x={24} y={24} text={`${key('left')} / ${key('right')} · Move     ${key('jump')} · Jump     ${key('restart')} · Restart`} />
    <Text x={24} y={48} text={`Jumps ${jumps} · Score ${score}`} />
    <Text x={472} y={targetY - 29} text="Jump target" />
  </>;
}

export function createGame(player: Player, targetY: number) {
  return renderGame(() => <HUD targetY={targetY} />, {
    bindStore,
    stateVersion: 'store-jump-v2',
    seed: 27931,
    actions,
    tick({ input, step, delta, read, commitChange, writeback, schedule, timerDue, random, external, enqueueNative }) {
      if (input.edges.some(e => e.action === 'restart' && e.pressed)) {
        const initial = newRound();
        initial.jumpHeld = input.held('jump');
        player.resetBody(initial.body);
        commitChange('restart', draft => { Object.assign(draft, initial); });
        return;
      }

      const previous = read();
      let jumpHeld = previous.jumpHeld;
      let jump = false;
      for (const edge of input.edges) {
        if (edge.action !== 'jump') continue;
        if (edge.pressed && !jumpHeld && previous.player.grounded) jump = true;
        jumpHeld = edge.pressed;
      }
      const firstJump = jump && previous.jumps === 0;
      if (firstJump) schedule('reward', step + 12);
      // A pending reward from a previous round cannot pay out on the new first jump.
      const reward = previous.jumps > 0 && timerDue('reward') ? 1 + random('reward') % 7 : 0;
      // A complete tap between physics steps moves once. Forced releases cancel the tap.
      const moving = (action: 'left' | 'right') => input.held(action) ||
        (input.edges.some(e => e.action === action && e.pressed) &&
          !input.edges.some(e => e.action === action && e.cause));
      const direction = Number(moving('right')) - Number(moving('left'));
      const vx = direction > 0 && previous.player.grounded && !jump ? 360 : direction * 300;
      const vy = jump ? -342 : Math.min(720, previous.player.vy + 1080 * delta);
      const pose = player.movePlayer(previous.player, vx, vy, delta);
      const dropActive = previous.dropActive || firstJump;
      const body = dropActive ? player.drop(previous.body, delta) : previous.body;
      const zoneInside = player.inZone(body);
      if (zoneInside && !previous.zoneInside) enqueueNative('checkpoint-entered', 1);
      const entries = external('checkpoint-entered').length;
      if (dropActive) writeback(s => s.body, previous.body, body);
      commitChange('move', draft => {
        draft.player = pose;
        draft.jumpHeld = jumpHeld;
        if (jump) draft.jumps++;
        draft.dropActive = dropActive;
        draft.score += reward;
        draft.entered += entries;
        draft.zoneInside = zoneInside;
        draft.reachedTarget ||= pose.y < targetY;
      });
    },
    assertions: {
      reachedTarget: { kind: 'target', test: s => s.reachedTarget },
      checkpoint: { kind: 'checkpoint', test: s => s.entered > 0 },
    },
  });
}
