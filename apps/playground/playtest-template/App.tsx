import * as React from 'react';
import { createGameStore, renderGame, Text } from '@godot-js/react/game';
import type Player from './Player';

// Enable this change in a candidate and replay the original two Space presses.
const allowDoubleJump = false;
const seed = 27931;
type JumpState = {
  jumps: number; rng: number; score: number; due: number; entered: number;
  reachedTarget: boolean; jumpHeld: boolean; airJumpUsed: boolean;
};
const { bindStore, useStore } = createGameStore<JumpState>({
  jumps: 0, rng: seed, score: 0, due: 0, entered: 0, reachedTarget: false, jumpHeld: false, airJumpUsed: false,
});

const actions = {
  left: ['ArrowLeft', 'Gamepad0.Button14'],
  right: ['ArrowRight', 'Gamepad0.Button15'],
  jump: ['Space', 'Gamepad0.Button0'],
} as const;
const key = (action: keyof typeof actions) => actions[action][0].replace(/^(Arrow|Key)/, '');

export function createGame(player: Player, targetY: number, checkpointEntries: () => number) {
  function Score() {
    const jumps = useStore(s => s.jumps);
    const score = useStore(s => s.score);
    return <>
      <Text x={24} y={24} text={`${key('left')} / ${key('right')} · Move     ${key('jump')} · Jump`} />
      <Text x={24} y={48} text={`Jumps ${jumps} · Score ${score}`} />
      <Text x={472} y={targetY - 29} text="Jump target" />
    </>;
  }

  return renderGame(Score, {
    bindStore,
    stateVersion: 'jump-store-v3',
    seed,
    actions,
    tick({ step, delta, input, read, commitChange, schedule, timerDue, random }) {
      let { jumps, rng, score, due, entered, reachedTarget, jumpHeld, airJumpUsed } = read();
      let jump = false;
      const grounded = player.is_on_floor();
      const canJump = grounded || (allowDoubleJump && !airJumpUsed);
      for (const edge of input.edges) {
        if (edge.action !== 'jump') continue;
        if (edge.pressed && !jumpHeld && canJump) jump = true;
        jumpHeld = edge.pressed;
      }
      if (jump) {
        if (!grounded) airJumpUsed = true;
        jumps++;
        if (jumps === 1) {
          due = step + 12;
          schedule('reward', due);
          player.releaseBody();
        }
      }
      if (timerDue('reward')) {
        rng = random('reward');
        score += 1 + rng % 7;
        due = 0;
      }
      entered += checkpointEntries();
      const horizontal = Number(input.held('right')) - Number(input.held('left'));
      const vertical = jump ? -342 : grounded ? 18 : Math.min(720, player.velocity.y + 1080 * delta);
      player.movePlayer(horizontal * 300, vertical);
      if (player.is_on_floor()) airJumpUsed = false;
      reachedTarget ||= player.position.y < targetY;
      commitChange('move', draft => {
        Object.assign(draft, { jumps, rng, score, due, entered, reachedTarget, jumpHeld, airJumpUsed });
      });
    },
    assertions: {
      reachedTarget: { kind: 'target', test: state => state.reachedTarget },
      checkpoint: { kind: 'checkpoint', test: state => state.entered > 0 },
    },
  });
}
