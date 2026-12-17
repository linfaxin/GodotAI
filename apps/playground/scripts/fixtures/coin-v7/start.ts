import { Label, PackedScene, ResourceLoader, Vector2, type Node } from 'godot';
import type Coin from './Coin';
import type { PlaytestEntry, PlaytestObject } from './Playtest';

export function start({ mount, entry }: { mount: Node; entry?: PlaytestEntry }) {
  const coin = (ResourceLoader.load('res://coin.tscn') as PackedScene).instantiate() as Coin;
  mount.add_child(coin);
  const label = new Label();
  label.position = new Vector2(32, 32);
  mount.add_child(label);
  coin.present = () => {
    const { count, score } = coin.reader.getSnapshot();
    label.text = 'Coin Toss · Z\nCoins ' + count + '\nScore ' + score;
  };
  const unsubscribe = coin.reader.subscribe(coin.present);
  coin.present();
  const channel = entry?.bindPlaytest?.(value => coin.playtest.command(value));
  if (channel) coin.publish = value => channel.emit(value as PlaytestObject);
  coin.playtest.ready({ pause: false });
  channel?.ready();
  return unsubscribe;
}
