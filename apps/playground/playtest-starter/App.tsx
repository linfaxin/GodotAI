import React from 'react';
import { EngineNode } from '@godot-js/react/engine';
import { Label } from 'godot';

export default function App({ count }: { count: number }) {
  return <EngineNode ctor={Label} native={{ text: 'Hello React + Godot\nSpace · ' + count }} />;
}
