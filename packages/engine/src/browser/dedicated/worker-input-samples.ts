import type { PlaytestInputBatch, PlaytestInputMap, PlaytestInputSample } from '../../playtest/input-lifecycle.js';

type Sample = PlaytestInputSample;
type Phase = Sample['phase'];
type Device = Sample['device'];
type Point = { normalizedX?: unknown; normalizedY?: unknown; identifier?: unknown };
type MouseRect = Pick<DOMRectReadOnly, 'left' | 'top' | 'width' | 'height'>;
function sameRect(a: MouseRect, b: MouseRect) {
  return a.left === b.left && a.top === b.top && a.width === b.width && a.height === b.height;
}
const coordinate = (n: unknown) =>
  typeof n === 'number' && Number.isFinite(n) ? Math.min(1, Math.max(0, Math.round(n * 10_000) / 10_000)) : undefined;
const boundaryLimit = 48;

/** Browser-local press identities. No key text or browser pointer identifiers
 * are copied into recordings. A new host never inherits another host's proof. */
export function createPhysicalInputSource(
  send: (batch: PlaytestInputBatch) => void,
  now = () => Math.floor(performance.now()),
  source = Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-'),
  readMouseRect?: () => MouseRect
) {
  let sequence = 0,
    focus = 0;
  let capture: { id: number; map: PlaytestInputMap } | undefined;
  let pending: { request: number; contacts: Sample[]; samples: Sample[]; overflow: boolean } | undefined;
  const held = new Map<string, Sample>();
  // Keep geometry local to the current press. An unobserved layout change
  // that has already reverted cannot invalidate a recorded contact.
  let mouseRect: MouseRect | undefined;
  let crossedRect = false;
  const interruptedButtons = new Set<string>();
  const pads = new Map<number, string>();
  const mapped = (s: Sample): Sample | undefined => {
    if (!capture) return;
    if (s.pointerId !== undefined) return capture.map.canvasPointers ? s : undefined;
    const action = Object.hasOwn(capture.map.keys, s.control) ? capture.map.keys[s.control] : undefined;
    return typeof action === 'string' ? { ...s, action } : undefined;
  };
  function batch(handoff: boolean, samples: Sample[], contacts: Sample[] = []) {
    if (!capture) return;
    const select = (xs: Sample[]) => xs.map(mapped).filter((s): s is Sample => !!s);
    const events = select(samples);
    if (events.length || handoff)
      send({
        version: 1,
        source,
        captureId: capture.id,
        through: handoff ? sequence : events[events.length - 1].sequence,
        samples: events,
        held: select(contacts).slice(0, 32),
        handoff,
        sampledAt: now(),
      });
  }
  function sample(
    device: Device,
    control: string,
    phase: Phase,
    at: number,
    list: Sample[],
    key = device + ':' + control,
    point?: Point
  ) {
    const prior = held.get(key);
    if (phase === 'down' ? prior || held.size >= 128 : !prior) return;
    let pointer: Pick<Sample, 'pointerId' | 'x' | 'y'> | undefined;
    if (device === 'mouse' || device === 'touch') {
      const x = coordinate(point?.normalizedX) ?? prior?.x,
        y = coordinate(point?.normalizedY) ?? prior?.y;
      if (x === undefined || y === undefined) return;
      let pointerId = prior?.pointerId ?? 0;
      if (!prior && device === 'touch') {
        const used = new Set([...held.values()].filter((s) => s.device === device).map((s) => s.pointerId));
        while (used.has(pointerId)) pointerId++;
        if (pointerId >= 8) return;
      }
      pointer = { pointerId, x, y };
    }
    const s: Sample = {
      device,
      control,
      phase,
      sequence: ++sequence,
      pressId: prior?.pressId ?? sequence,
      focus: prior?.focus ?? focus,
      downMs: prior?.downMs ?? at,
      sampleMs: at,
      offsetMs: 0,
      ...pointer,
    };
    if (phase === 'up' || phase === 'cancel') {
      held.delete(key);
      if (device === 'mouse') mouseRect = undefined;
    } else held.set(key, s);
    list.push(s);
    if (pending) {
      if (pending.samples.length >= boundaryLimit) pending.overflow = true;
      else pending.samples.push(s);
    }
  }
  function cancel(test: (s: Sample) => boolean) {
    const events: Sample[] = [],
      at = now();
    for (const [key, s] of held) if (test(s)) sample(s.device, s.control, 'cancel', at, events, key);
    for (let i = 0; i < events.length; i += 32) batch(false, events.slice(i, i + 32));
  }
  return {
    begin(request: number) {
      pending = { request, contacts: [...held.values()], samples: [], overflow: false };
    },
    reject(request: number) {
      if (pending?.request === request) pending = undefined;
    },
    activate(request: number, id: number, map: PlaytestInputMap) {
      const boundary = pending?.request === request ? pending : undefined;
      pending = undefined;
      if (boundary?.overflow) return false;
      const mouse = held.get('mouse:Primary');
      if (map.canvasPointers && mouse && mouseRect && readMouseRect &&
        boundary?.contacts.some(s => s.pressId === mouse.pressId) &&
        (crossedRect || !sameRect(mouseRect, readMouseRect()))) {
        // Only drop an inherited contact. releasePointers at the controller
        // cancels it once, without using a slot in the boundary sample queue.
        held.delete('mouse:Primary');
        mouseRect = undefined;
      }
      capture = { id, map };
      // Use the contact position at the boundary, then replay moves in order.
      // A real release while waiting for the acknowledgement invalidates that hold.
      const stillHeld = new Set([...held.values()].map((s) => s.pressId));
      const contacts = boundary?.contacts.filter((s) => stillHeld.has(s.pressId)) ?? [];
      batch(true, boundary?.samples ?? [], contacts);
      return true;
    },
    retire() {
      capture = undefined;
      pending = undefined;
    },
    ownsKey(code: string) {
      return !!capture && Object.hasOwn(capture.map.keys, code);
    },
    ownsPointers() {
      return !!capture?.map.canvasPointers;
    },
    cancelMouse() {
      cancel((s) => s.device === 'mouse');
    },
    blurKeyboard() {
      focus++;
      cancel((s) => s.device === 'keyboard');
    },
    reset() {
      focus++;
      for (const s of held.values()) if (s.device === 'gamepad') interruptedButtons.add(s.control);
      cancel(() => true);
      pads.clear();
    },
    gamepads(
      values: readonly ({ index: number; id: string; connected: boolean; buttons: readonly { pressed: boolean }[] } | null)[]
    ) {
      const events: Sample[] = [],
        at = now();
      for (const [index, id] of pads) {
        if (values.some((p) => p?.connected && p.index === index && p.id === id)) continue;
        for (const s of held.values())
          if (s.device === 'gamepad' && s.control.startsWith('Gamepad' + index + '.')) interruptedButtons.add(s.control);
        cancel((s) => s.device === 'gamepad' && s.control.startsWith('Gamepad' + index + '.'));
        pads.delete(index);
      }
      for (const pad of values)
        if (pad?.connected && Number.isInteger(pad.index) && pad.index >= 0 && pad.index < 16) {
          pads.set(pad.index, pad.id);
          for (let i = 0; i < 64; i++) {
            const key = 'Gamepad' + pad.index + '.Button' + i;
            if (!pad.buttons[i]?.pressed) interruptedButtons.delete(key);
            if (interruptedButtons.has(key)) continue;
            if (pad.buttons[i]?.pressed || held.has('gamepad:' + key))
              sample('gamepad', key, pad.buttons[i]?.pressed ? 'down' : 'up', at, events);
          }
        }
      for (let i = 0; i < events.length; i += 32) batch(false, events.slice(i, i + 32));
    },
    /** True only for the explicitly opted-in surface, to avoid also routing a
     * trusted event through Godot's compatibility mouse / keyboard path. */
    event(type: string, fields: Record<string, unknown>, trusted: boolean, rect?: MouseRect) {
      if (!trusted) return false;
      const events: Sample[] = [],
        at = now();
      let owns = false;
      if (type === 'keydown' || type === 'keyup') {
        const code = fields.code;
        if (typeof code !== 'string' || !/^[a-zA-Z][a-zA-Z0-9]{0,63}$/.test(code)) return false;
        owns = !!capture && Object.hasOwn(capture.map.keys, code);
        if (!fields.repeat) sample('keyboard', code, type === 'keydown' ? 'down' : 'up', at, events);
      } else if (((type === 'mousedown' || type === 'mouseup') && fields.button === 0) || type === 'mousemove') {
        owns = !!capture?.map.canvasPointers;
        sample(
          'mouse',
          'Primary',
          type === 'mousedown' ? 'down' : type === 'mouseup' ? 'up' : 'move',
          at,
          events,
          undefined,
          fields
        );
        if (events.length && readMouseRect) {
          if (type === 'mousedown') {
            mouseRect = rect ?? readMouseRect();
            crossedRect = false;
          } else if (mouseRect && type === 'mousemove' && !crossedRect) {
            crossedRect = !sameRect(mouseRect, rect ?? readMouseRect());
          }
        }
      } else if (type.startsWith('pointer') && fields.pointerType === 'touch' && Number.isSafeInteger(fields.pointerId)) {
        owns = !!capture?.map.canvasPointers;
        sample(
          'touch',
          'Touch',
          type === 'pointerdown' ? 'down' : type === 'pointermove' ? 'move' : type === 'pointercancel' ? 'cancel' : 'up',
          at,
          events,
          'pointer:' + String(fields.pointerId),
          fields
        );
      } else if (type.startsWith('touch') && Array.isArray(fields.changedTouches)) {
        owns = !!capture?.map.canvasPointers;
        for (const point of fields.changedTouches as Point[]) {
          if (!Number.isSafeInteger(point.identifier)) continue;
          sample(
            'touch',
            'Touch',
            type === 'touchstart' ? 'down' : type === 'touchmove' ? 'move' : type === 'touchcancel' ? 'cancel' : 'up',
            at,
            events,
            'touch:' + String(point.identifier),
            point
          );
        }
      }
      batch(false, events);
      return owns;
    },
  };
}
