import * as React from 'react'
import { createGameStore, renderGame } from './game'
import { EngineNode } from '@godot-js/react/engine'
import { ColorRect, Label, Vector2 } from 'godot'

const { useStore, bindStore } = createGameStore({ x: 100, score: 0 })

function Player() {
  const x = useStore(s => s.x)
  return <EngineNode ctor={ColorRect} native={{ size: new Vector2(24, 24), position: new Vector2(x, 160) }} />
}

function Score() {
  const score = useStore(s => s.score)
  return <EngineNode ctor={Label} native={{ text: `Score ${score}`, position: new Vector2(24, 24) }} />
}

function Game() {
  return <><Player /><Score /></>
}

export const start = renderGame(Game, {
  bindStore,
  stateVersion: 'runner-v1',
  actions: {
    left: ['ArrowLeft', 'KeyA'],
    right: ['ArrowRight', 'KeyD'],
    add: ['Space'],
  },
  onInput({ input, commitChange }) {
    const n = input.edges.filter(e => e.action === 'add' && e.pressed).length
    if (n) commitChange('score', draft => { draft.score += n })
  },
  tick({ input, delta, commitChange }) {
    const dir = Number(input.held('right')) - Number(input.held('left'))
    if (dir) commitChange('move', draft => {
      draft.x = Math.max(0, Math.min(900, draft.x + dir * 300 * delta))
    })
  },
  assertions: {
    scored: { kind: 'target', test: s => s.score > 0 },
    inBounds: { kind: 'invariant', test: s => s.x >= 0 && s.x <= 900 },
  },
})
