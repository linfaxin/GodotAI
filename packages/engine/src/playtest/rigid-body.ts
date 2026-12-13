import type { ControlledPlaytestStore, PlaytestObject } from './game.js';
import type { GameStoreScope, StoreSelector, StoreSnapshot, StoreWritebackReceipt } from './store.js';

/** World-space pose and velocity from one completed 2D physics step. */
export type PlaytestRigidBody2DPose = {
  x: number;
  y: number;
  angle: number;
  vx: number;
  vy: number;
  spin: number;
  frozen: boolean;
  /** Omitted by legacy adapters that do not expose native sleep state. */
  sleeping?: boolean;
};

export function isPlaytestRigidBody2DPose(value: unknown): value is PlaytestRigidBody2DPose {
  if (!value || typeof value !== 'object') return false;
  const { x, y, angle, vx, vy, spin, frozen, sleeping } = value as Partial<PlaytestRigidBody2DPose>;
  return [x, y, angle, vx, vy, spin].every(Number.isFinite) && typeof frozen === 'boolean'
    && (!('sleeping' in value) || typeof sleeping === 'boolean');
}

type Binding = {
  scope: GameStoreScope<PlaytestRigidBody2DPose>;
  read(): PlaytestRigidBody2DPose | undefined;
};

/** Gather a root Store's bound bodies before staging any of their poses. */
export function createPlaytestRigidBody2DWriteback<State extends PlaytestObject>(store: ControlledPlaytestStore<State>) {
  const bodies = new Map<string, Binding>();
  return Object.freeze({
    /** Reusing a key replaces the previous body. The old disposer cannot remove its replacement. */
    bind(key: string, select: StoreSelector<State, PlaytestRigidBody2DPose>, read: Binding['read']) {
      const binding: Binding = { scope: store.createScope(select), read };
      bodies.set(key, binding);
      return () => { if (bodies.get(key) === binding) bodies.delete(key); };
    },
    /** Invoke from staged.writeback. Undefined samples represent missing native bodies. */
    writeback(): readonly StoreWritebackReceipt[] {
      const samples: { key: string; binding: Binding; pose: PlaytestRigidBody2DPose;
        target: StoreSnapshot<PlaytestRigidBody2DPose> }[] = [];
      for (const [key, binding] of [...bodies]) {
        if (bodies.get(key) !== binding) continue;
        const target = binding.scope.read();
        if (!target) continue;
        const pose = binding.read();
        if (pose === undefined || bodies.get(key) !== binding) continue;
        if (!isPlaytestRigidBody2DPose(pose)) throw Error('Invalid native RigidBody2D pose');
        const { x, y, angle, vx, vy, spin, frozen, sleeping } = pose;
        if ('sleeping' in target && sleeping === undefined) throw Error('Missing native RigidBody2D sleep state');
        samples.push({ key, binding, target, pose: { x, y, angle, vx, vy, spin, frozen,
          ...(sleeping !== undefined && { sleeping }) } });
      }
      const receipts: StoreWritebackReceipt[] = [];
      for (const { key, binding, target, pose } of samples) {
        if (bodies.get(key) === binding) receipts.push(binding.scope.writeback(pose, { expectedTarget: target }));
      }
      return receipts;
    },
  });
}
