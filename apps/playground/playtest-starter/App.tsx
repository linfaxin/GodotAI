import * as React from 'react'
import { createGameStore, renderGame, Text } from '@godot-js/react/game'

type State = { count: number }
const { useStore, bindStore } = createGameStore<State>({ count: 0 })
const actions = { increment: ['Space', 'Gamepad0.Button0'] } as const

function App() {
  const count = useStore(s => s.count)
  return <Text x={0} y={0} text={`Hello React + Godot\n${actions.increment[0].replace(/^Key/, '')} · ${count}`} />
}

function validCount(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export const start = renderGame(App, {
  bindStore,
  stateVersion: 'counter-v1',
  actions,
  onInput({ input, commitChange }) {
    const presses = input.edges.filter(e => e.action === 'increment' && e.pressed).length
    if (presses) commitChange('increment', draft => { draft.count += presses })
  },
  assertions: {
    counted: { kind: 'target', test: s => s.count >= 1 },
    validCount: { kind: 'invariant', test: s => validCount(s.count) },
  },
  validateStoreCheckpoint: s => Object.keys(s).length === 1 && validCount(s.count),
})
