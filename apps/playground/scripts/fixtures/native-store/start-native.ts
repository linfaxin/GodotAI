import { Label, Vector2, type Node } from 'godot';
import { mountCounter } from './mount-counter';
import type { PlaytestEntry, PlaytestObject } from './Playtest';

export function start({ mount, entry }: { mount: Node; entry?: PlaytestEntry }) {
  const counter = mountCounter(mount);
  const label = new Label();
  label.position = new Vector2(32, 32);
  mount.add_child(label);
  const paint = () => {
    label.text = 'Godot Store\nSpace · ' + counter.reader.getSnapshot().count;
  };
  const unsubscribe = counter.reader.subscribe(paint);
  counter.present = paint;
  paint();

  const channel = entry?.bindPlaytest?.(value => { counter.playtest.command(value); });
  if (channel) counter.publish = value => channel.emit(value as PlaytestObject);
  counter.playtest.ready({ pause: false });
  channel?.ready();
  return unsubscribe;
}
