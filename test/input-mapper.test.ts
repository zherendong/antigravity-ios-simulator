import { describe, expect, it } from 'vitest';
import { classifyGesture, clientToDevicePoint } from '../src/ui/input-mapper.js';

describe('input-mapper', () => {
  const screen = { width: 393, height: 852, scale: 3 };

  it('maps portrait canvas coordinates to logical points', () => {
    const bounds = { left: 100, top: 50, width: 200, height: 400 };
    expect(clientToDevicePoint(200, 250, bounds, screen, 'portrait')).toEqual({ x: 197, y: 426 });
  });

  it('swaps logical width/height in landscape mode and clamps out-of-bounds values', () => {
    const bounds = { left: 0, top: 0, width: 500, height: 250 };
    expect(clientToDevicePoint(500, 250, bounds, screen, 'landscape')).toEqual({ x: 852, y: 393 });
    expect(clientToDevicePoint(-40, -10, bounds, screen, 'landscape')).toEqual({ x: 0, y: 0 });
  });

  it('classifies short movement as tap and enforces >=35ms duration for swipes', () => {
    expect(classifyGesture({ x: 100, y: 100 }, { x: 103, y: 102 }, 15)).toEqual({
      kind: 'tap',
      pt: { x: 103, y: 102 },
    });
    expect(classifyGesture({ x: 100, y: 400 }, { x: 100, y: 150 }, 12)).toEqual({
      kind: 'swipe',
      from: { x: 100, y: 400 },
      to: { x: 100, y: 150 },
      durationMs: 35,
    });
  });
});
