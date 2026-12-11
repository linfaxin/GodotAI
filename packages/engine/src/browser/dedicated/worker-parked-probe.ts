import type {GameProbeData} from './worker-game-probe.js';

export interface ParkedDrawProof {
  step: number;
  iteration: number;
  renderSerial: number;
  geometryEpoch: number;
}

export function validParkedProbeStep(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) > 0;
}

export function readParkedDrawProof(value: unknown, step: number, data: GameProbeData): ParkedDrawProof | undefined {
  if (!value || typeof value !== 'object' || data.mode !== 'rendered') return;
  const proof = value as Partial<ParkedDrawProof>;
  const {iteration, renderSerial} = data.frame;
  const geometryEpoch = data.image.geometry.epoch;
  if (proof.step === step && proof.iteration === iteration && proof.renderSerial === renderSerial
    && proof.geometryEpoch === geometryEpoch) return {step, iteration, renderSerial, geometryEpoch};
}
