export interface PlaytestHitPoint { x: number; y: number }

export interface PlaytestFrameHit {
  point: PlaytestHitPoint;
  viewport: PlaytestHitPoint;
  target: { path: string; type: string } | null;
}

function readPoint(value: unknown): PlaytestHitPoint | undefined {
  if (!value || typeof value !== 'object') return;
  const { x, y } = value as Partial<PlaytestHitPoint>;
  if (typeof x === 'number' && Number.isFinite(x) && typeof y === 'number' && Number.isFinite(y)) return { x, y };
}

export function readPlaytestHitPoint(value: unknown) {
  const point = readPoint(value);
  if (point && point.x >= 0 && point.x < 1 && point.y >= 0 && point.y < 1) return point;
}

export function readPlaytestFrameHit(value: unknown): PlaytestFrameHit | undefined {
  if (!value || typeof value !== 'object') return;
  const { point, viewport, target } = value as Partial<PlaytestFrameHit>;
  const position = readPoint(point);
  const size = readPoint(viewport);
  if (!position || !size || size.x <= 0 || size.y <= 0) return;
  if (target === null) return { point: position, viewport: size, target };
  if (target && typeof target.path === 'string' && target.path.startsWith('/root/') && target.path.length <= 2048 &&
      typeof target.type === 'string' && target.type.length > 0 && target.type.length <= 128)
    return { point: position, viewport: size, target: { path: target.path, type: target.type } };
}
