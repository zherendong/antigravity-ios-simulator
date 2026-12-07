import type { Orientation, ScreenPoints } from '../shared/types.js';

export interface LogicalPoint {
  x: number;
  y: number;
}

export function getEffectiveScreenDimensions(
  screenPoints: ScreenPoints,
  orientation: Orientation,
): { width: number; height: number } {
  return orientation === 'landscape'
    ? { width: screenPoints.height, height: screenPoints.width }
    : { width: screenPoints.width, height: screenPoints.height };
}

/**
 * Maps a client position to a box drawn turned clockwise by `angleDeg` about `center`, with `size` its on-screen
 * size before turning. Returns the position normalized to 0..1 across the box's own width and height, clamped.
 */
export function clientToRotatedBoxPoint(
  clientX: number,
  clientY: number,
  center: { x: number; y: number },
  size: { width: number; height: number },
  angleDeg: number,
): LogicalPoint {
  if (size.width <= 0 || size.height <= 0) return { x: 0, y: 0 };
  const a = (-angleDeg * Math.PI) / 180;
  const dx = clientX - center.x;
  const dy = clientY - center.y;
  const localX = dx * Math.cos(a) - dy * Math.sin(a);
  const localY = dx * Math.sin(a) + dy * Math.cos(a);
  return {
    x: Math.max(0, Math.min(1, localX / size.width + 0.5)),
    y: Math.max(0, Math.min(1, localY / size.height + 0.5)),
  };
}

export interface GestureCallbacks {
  onTap: (pt: LogicalPoint) => void;
  onSwipe: (from: LogicalPoint, to: LogicalPoint, durationMs: number) => void;
}

export function classifyGesture(
  start: LogicalPoint,
  end: LogicalPoint,
  elapsedMs: number,
  swipeThresholdPt = 8,
): { kind: 'tap'; pt: LogicalPoint } | { kind: 'swipe'; from: LogicalPoint; to: LogicalPoint; durationMs: number } {
  const dist = Math.hypot(end.x - start.x, end.y - start.y);
  if (dist < swipeThresholdPt) {
    return { kind: 'tap', pt: end };
  }
  return {
    kind: 'swipe',
    from: start,
    to: end,
    durationMs: Math.max(35, Math.round(elapsedMs)),
  };
}
