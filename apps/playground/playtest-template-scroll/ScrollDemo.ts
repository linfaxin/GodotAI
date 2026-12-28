import { Callable, Control, Node, NodePath, ScrollContainer } from 'godot';

type Offset = { x: number; y: number };

function validOffset(value: unknown): value is Offset {
  if (!value || typeof value !== 'object') return false;
  const { x, y } = value as Partial<Offset>;
  return typeof x === 'number' && Number.isSafeInteger(x) && x >= 0
    && typeof y === 'number' && Number.isSafeInteger(y) && y >= 0;
}

export type ScrollState = {
  active: 'first' | 'second';
  revision: number;
  first: Offset;
  second: Offset;
};

export function validState(state: Readonly<Record<string, unknown>>): state is ScrollState {
  return (state.active === 'first' || state.active === 'second')
    && Number.isSafeInteger(state.revision) && Number(state.revision) >= 0
    && validOffset(state.first) && validOffset(state.second);
}

export default class ScrollDemo extends Control {
  private viewport!: ScrollContainer;

  _ready() {
    this.process_mode = Node.ProcessMode.PROCESS_MODE_ALWAYS;
    this.viewport = this.get_node(new NodePath('Viewport')) as ScrollContainer;
  }

  readOffset(): Offset {
    return { x: Number(this.viewport.scroll_horizontal), y: Number(this.viewport.scroll_vertical) };
  }

  check(state: ScrollState, native?: Readonly<Record<string, unknown>>) {
    const offset = native?.offset;
    const expected = state[state.active];
    if (!validOffset(offset) || offset.x !== expected.x || offset.y !== expected.y)
      throw Error('Scroll offset differs from active pane');
    const actual = this.readOffset();
    if (actual.x !== offset.x || actual.y !== offset.y) throw Error('Scroll viewport clamped the recorded offset');
  }

  scrollPort() {
    const horizontal = this.viewport.get_h_scroll_bar();
    const vertical = this.viewport.get_v_scroll_bar();
    if (!horizontal || !vertical) throw Error('Scroll viewport requires both scroll bars');
    return {
      read: () => this.readOffset(),
      write: (offset: Offset) => {
        // A projection also ends any native thumb drag or content inertia.
        for (const bar of [horizontal, vertical]) {
          if (!bar.visible) continue;
          bar.hide();
          bar.show();
        }
        this.viewport.scroll_horizontal = offset.x;
        this.viewport.scroll_vertical = offset.y;
      },
      subscribe(change: () => void) {
        const callback = Callable.create((_value: number) => change());
        horizontal.value_changed.connect(callback);
        vertical.value_changed.connect(callback);
        return () => {
          horizontal.value_changed.disconnect(callback);
          vertical.value_changed.disconnect(callback);
        };
      },
    };
  }
}
