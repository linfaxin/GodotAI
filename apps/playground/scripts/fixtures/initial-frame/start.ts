import { Button, Color, ColorRect, Control, Vector2, type Node } from 'godot';
import { mountCounter } from './mount-counter';
import type { PlaytestEntry, PlaytestObject } from './Playtest';

export function start({ mount, entry }: { mount: Node; entry?: PlaytestEntry }) {
  const counter = mountCounter(mount);
  const button = (name: string) => {
    const node = new Button();
    node.set_name(name);
    node.size = new Vector2(32, 32);
    mount.add_child(node);
    return node;
  };
  button('Back');
  const front = button('Front');
  const marker = new ColorRect();
  marker.mouse_filter = Control.MouseFilter.MOUSE_FILTER_IGNORE;
  marker.position = new Vector2(48, 48);
  marker.size = new Vector2(64, 64);
  mount.add_child(marker);
  // Recording and verification must also lay out the full marker before play.
  const root = mount.get_tree()!.root as Node & { size: Vector2 };
  if (root.size.x < marker.position.x + marker.size.x || root.size.y < marker.position.y + marker.size.y)
    throw Error('Initial frame marker exceeds the viewport');
  const paint = () => {
    front.visible = counter.reader.getSnapshot().ticks === 0;
    marker.color = front.visible ? new Color(1, 0, 0, 1) : new Color(0, 1, 0, 1);
  };
  const unsubscribe = counter.reader.subscribe(paint);
  counter.present = paint;
  paint();

  const channel = entry?.bindPlaytest?.(value => counter.playtest.command(value));
  if (channel) counter.publish = value => channel.emit(value as PlaytestObject);
  counter.playtest.ready({ pause: false });
  channel?.ready();
  return unsubscribe;
}
