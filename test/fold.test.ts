import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseScreens } from '../src/driver/devicectl.js';
import { halfTurns, pointOnFace, rightTurnFor } from '../src/ui/duo-model.js';

const fixture = JSON.parse(
  fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'devicectl-displays-duo.json'), 'utf8'),
);

describe('devicectl screens', () => {
  it('counts a dimmed backlight (the lock screen just after a wake) as lit, and none when asleep', () => {
    const withBacklight = (cover: string, inner: string) => {
      const copy = structuredClone(fixture);
      const [a, b] = copy.result.displays.filter((d: any) => d.type && 'integrated' in d.type);
      a.backlightState = cover;
      b.backlightState = inner;
      return parseScreens(copy).map((screen) => screen.lit);
    };
    expect(withBacklight('inactiveOn', 'off')).toEqual([true, false]);
    expect(withBacklight('off', 'off')).toEqual([false, false]);
  });

  it("reads an iPhone Duo's cover and inner screens, main screen first", () => {
    const [cover, inner] = parseScreens(fixture);
    expect(cover).toEqual({
      name: 'LCD',
      primary: true,
      lit: true,
      active: true,
      quarterTurns: 0,
      pixels: { width: 1398, height: 2034 },
      scale: 3,
      chromeIdentifier: 'com.apple.dt.devicekit.chrome.phone15',
      maskIdentifier: '1C896A2B-F0D7-405C-8D0F-66E4B80AD044',
    });
    expect(inner).toMatchObject({ name: 'LCD-1', primary: false, lit: false, quarterTurns: 1, pixels: { width: 2007, height: 2853 } });
    expect(inner.chromeIdentifier).toBe('com.apple.dt.devicekit.chrome.phone14');
  });

  it('skips displays that are not built in, and reads nothing from other output', () => {
    const external = { ...fixture.result.displays[0], name: 'External', type: { external: {} } };
    expect(parseScreens({ result: { displays: [external] } })).toEqual([]);
    expect(parseScreens({ info: { outcome: 'failed' } })).toEqual([]);
    expect(parseScreens(null)).toEqual([]);
  });
});

describe('foldable model', () => {
  it('opens the halves toward the viewer equally with the inner screen in use', () => {
    const turns = (hinge: number, cover: number) => Object.values(halfTurns({ hinge, cover })).map((n) => Math.round(n * 1000) / 1000 + 0);
    expect(turns(180, 0)).toEqual([0, 0, 0]);
    expect(turns(130, 0)).toEqual([25, 25, 0]);
    expect(turns(90, 0)).toEqual([45, 45, 0]);
  });

  it('turns the left half over to show the cover, with the right half behind it at the hinge angle', () => {
    const turns = (hinge: number, cover: number) => Object.values(halfTurns({ hinge, cover })).map((n) => Math.round(n * 1000) / 1000 + 0);
    expect(turns(0, 1)).toEqual([180, 0, -0.5]);
    expect(turns(45, 1)).toEqual([180, -45, -0.5]);
    // At rest the cover in use faces the viewer at any angle, the right half behind it.
    expect(turns(95, 1).slice(0, 2)).toEqual([180, -95]);
    // While the hinge is moved by hand, the view follows the opening: by 105 degrees the right half faces the viewer
    // and the cover has swung away from it, so the turn to the inner screen's view is small.
    const moving = halfTurns({ hinge: 105, cover: 1, follow: 1 });
    expect(moving.right + 0).toBe(0);
    expect(moving.left).toBe(75);
    expect(halfTurns({ hinge: 45, cover: 1, follow: 1 }).right).toBe(-45);
    // On the way over the halves stay the hinge angle apart: 180 less the sum of their turns.
    for (const cover of [0, 0.3, 0.7, 1]) {
      const { left, right } = halfTurns({ hinge: 60, cover });
      expect(180 - (left + right)).toBeCloseTo(60, 6);
    }
  });

  it('keeps the device in the middle of the view as it opens and turns over', () => {
    // Half way through opening from closed, the left half stands straight out toward the viewer: the right half alone
    // spans the view, so it is in the middle.
    expect(halfTurns({ hinge: 90, cover: 0.5, right: 0 }).shift).toBeCloseTo(-0.5, 6);
    expect(halfTurns({ hinge: 180, cover: 0.2, right: 0 }).shift).toBeCloseTo(0, 6);
  });

  it('turns over about the right half: opening from closed swings only the left half', () => {
    // A turn over moves the right half from where it was to where it ends up; the left half follows the hinge.
    for (const hinge of [0, 40, 120, 180]) {
      const { left, right } = halfTurns({ hinge, cover: 0.5, right: 0 });
      expect(right).toBe(0);
      expect(left).toBeCloseTo(180 - hinge, 6);
    }
    expect(rightTurnFor(180, 0)).toBe(0);
    expect(rightTurnFor(0, 1) + 0).toBe(0);
  });

  it('finds where a point seen on a turned face lies on it', () => {
    const P = 4950;
    for (const [hinge, turn, depth, hingeZ] of [[0, 25, 0, 0], [-20, -40, 0, 0], [10, 180, 28, -28], [0, 150, 28, -14]]) {
      for (const [u, v] of [[-300, 120], [-40, -250], [200, 10]]) {
        // Where the face point (u, v) is drawn: turned about the hinge, then seen in perspective.
        const a = (turn * Math.PI) / 180;
        const x = hinge + u * Math.cos(a) - depth * Math.sin(a);
        const z = hingeZ - u * Math.sin(a) - depth * Math.cos(a);
        const k = P / (P - z);
        const found = pointOnFace(x * k, v * k, P, hinge, turn, depth, hingeZ);
        expect(found!.u).toBeCloseTo(u, 6);
        expect(found!.v).toBeCloseTo(v, 6);
      }
    }
  });
});

describe('fold requests', () => {
  it('turns positions and angles into a hinge angle', async () => {
    const { foldDegrees } = await import('../src/server/tools.js');
    expect(foldDegrees('closed', undefined)).toBe(0);
    expect(foldDegrees('open', 90)).toBe(180);
    expect(foldDegrees('half_open', undefined)).toBe(130);
    expect(foldDegrees('half_open', 75)).toBe(75);
    expect(foldDegrees('half_open', 180)).toBeNull();  // that is open
    expect(foldDegrees(undefined, 0)).toBe(0);  // the pane sends angles, the ends included
    expect(foldDegrees(undefined, 180)).toBe(180);
    expect(foldDegrees(undefined, 181)).toBeNull();
    expect(foldDegrees(undefined, undefined)).toBeNull();
    expect(foldDegrees('ajar', 90)).toBeNull();
  });
});
