import { Color, Node2D, Rect2, Vector2 } from 'godot';

type State = { count: number; x: number; y: number };

export function validState(state: Readonly<Record<string, unknown>>): state is State {
  return typeof state.count === 'number' && Number.isSafeInteger(state.count) && state.count >= 0
    && typeof state.x === 'number' && state.x >= 0 && state.x <= 1
    && typeof state.y === 'number' && state.y >= 0 && state.y <= 1;
}

export function matchesMarker(state: Readonly<State>, marker: unknown) {
  return !!marker && typeof marker === 'object' && 'x' in marker && 'y' in marker
    && marker.x === state.x && marker.y === state.y;
}

export default class SavePointer extends Node2D {
  readonly initial = { count: 0, x: 0.5, y: 0.5 };
  private shown: Readonly<State> = this.initial;

  showMarker(state: Readonly<State>) {
    this.shown = state;
    this.queue_redraw();
  }

  observe() {
    return { marker: { x: this.shown.x, y: this.shown.y } };
  }

  _draw() {
    const size = this.get_viewport_rect().size;
    this.draw_rect(new Rect2(new Vector2(0, 0), size), new Color(0.07, 0.12, 0.17));
    this.draw_rect(new Rect2(new Vector2(size.x / 2, 0), new Vector2(size.x / 2, size.y)), new Color(0.09, 0.22, 0.25));
    this.draw_circle(new Vector2(this.shown.x * size.x, this.shown.y * size.y), 16, new Color(0.4, 1, 0.76));
  }
}
