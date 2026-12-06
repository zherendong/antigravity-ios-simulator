import type { Orientation, ScreenPoints } from '../shared/types.js';

export interface LogicalPoint {
  x: number;
  y: number;
}

export interface CanvasBounds {
  left: number;
  top: number;
  width: number;
  height: number;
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
 * Maps browser client coordinates inside the rendered simulator canvas to
 * clamped logical device points (pt), accounting for portrait/landscape orientation.
 */
export function clientToDevicePoint(
  clientX: number,
  clientY: number,
  bounds: CanvasBounds,
  screenPoints: ScreenPoints,
  orientation: Orientation,
): LogicalPoint {
  const { width, height } = getEffectiveScreenDimensions(screenPoints, orientation);
  if (bounds.width <= 0 || bounds.height <= 0) {
    return { x: 0, y: 0 };
  }
  const normX = Math.max(0, Math.min(1, (clientX - bounds.left) / bounds.width));
  const normY = Math.max(0, Math.min(1, (clientY - bounds.top) / bounds.height));
  return {
    x: Math.round(normX * width),
    y: Math.round(normY * height),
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
