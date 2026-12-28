import * as React from 'react'
import { createGameStore, renderGame, Rect, Text } from '@godot-js/react/game'

type State = { x: number, score: number }
const { useStore, bindStore } = createGameStore<State>({ x: 100, score: 0 })

function Game() {
  const x = useStore(s => s.x)
  const score = useStore(s => s.score)
  return <>
    <Rect x={x} y={160} width={24} height={24} />
    <Text x={24} y={24} text={`Score ${score}`} />
  </>
}

export const start = renderGame(Game, {
  bindStore,
  stateVersion: 'runner-v1',
  actions: { left: ['ArrowLeft', 'KeyA'], right: ['ArrowRight', 'KeyD'], add: ['Space'] },
  onInput({ input, commitChange }) {
    const n = input.edges.filter(e => e.action === 'add' && e.pressed).length
    if (n) commitChange('score', d => { d.score += n })
  },
  tick({ input, delta, commitChange }) {
    const dir = Number(input.held('right')) - Number(input.held('left'))
    if (dir) commitChange('move', d => {
      d.x = Math.max(0, Math.min(900, d.x + dir * 300 * delta))
    })
  },
  assertions: {
    scored: { kind: 'target', test: s => s.score > 0 },
    inBounds: { kind: 'invariant', test: s => s.x >= 0 && s.x <= 900 },
  },
})
