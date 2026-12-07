import { describe, expect, it } from 'vitest';
import { classifyGesture, clientToRotatedBoxPoint } from '../src/ui/input-mapper.js';

describe('input-mapper', () => {
  const center = { x: 200, y: 250 };
  const size = { width: 200, height: 400 };  // the box before turning

  it('maps positions in an unturned box', () => {
    expect(clientToRotatedBoxPoint(200, 250, center, size, 0)).toEqual({ x: 0.5, y: 0.5 });
    expect(clientToRotatedBoxPoint(100, 50, center, size, 0)).toEqual({ x: 0, y: 0 });
  });

  it('undoes a quarter turn either way', () => {
    // Turned clockwise, the box's top-left corner is drawn at the top-right of its bounds.
    const cw = clientToRotatedBoxPoint(400, 150, center, size, 90);
    expect(cw.x).toBeCloseTo(0);
    expect(cw.y).toBeCloseTo(0);
    // Turned counter-clockwise (or three quarters clockwise), it is drawn at the bottom-left.
    for (const angle of [-90, 270]) {
      const ccw = clientToRotatedBoxPoint(0, 350, center, size, angle);
      expect(ccw.x).toBeCloseTo(0);
      expect(ccw.y).toBeCloseTo(0);
    }
  });

  it('undoes a half turn and clamps positions outside the box', () => {
    const half = clientToRotatedBoxPoint(300, 450, center, size, 180);
    expect(half.x).toBeCloseTo(0);
    expect(half.y).toBeCloseTo(0);
    expect(clientToRotatedBoxPoint(-500, 2000, center, size, 0)).toEqual({ x: 0, y: 1 });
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
