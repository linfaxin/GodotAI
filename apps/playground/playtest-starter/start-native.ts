import { Label, Vector2, type Node } from 'godot';
import { mountCounter, type CounterHost } from './mount-counter';

export function start({ mount, host }: { mount: Node; host?: CounterHost }) {
  const { counter, unbind } = mountCounter(mount, host);
  const label = new Label();
  label.position = new Vector2(32, 32);
  mount.add_child(label);
  const present = () => { label.text = 'Hello Engine Worker\nSpace · ' + counter.getCount(); };
  present();
  const unsubscribe = counter.subscribe(present);
  return () => { unsubscribe(); unbind?.(); };
}
