import { PackedScene, ResourceLoader, type Node } from 'godot';

// The level owns the native nodes. The game owns the driver and React root.
export async function mountLevel<T extends Node>(ctx: { mount: object },
  run: (level: T) => Promise<() => Promise<void>>) {
  const level = (ResourceLoader.load('res://main.tscn') as PackedScene).instantiate() as T | null;
  if (!level) throw Error('Unable to instantiate res://main.tscn');
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    try { level.get_parent()?.remove_child(level); } finally { level.queue_free(); }
  };
  try {
    (ctx.mount as Node).add_child(level);
    const close = await run(level);
    return async () => {
      try { await close(); } finally { release(); }
    };
  } catch (error) {
    release();
    throw error;
  }
}
