import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseScreens } from '../src/driver/devicectl.js';
import { foldPoint, tiltDegrees, unfoldPoint } from '../src/ui/fold-view.js';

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

describe('fold geometry', () => {
  it('tilts each half by half of what the hinge lacks of 180 degrees', () => {
    expect([180, 130, 90, 0, 200].map(tiltDegrees)).toEqual([0, 25, 45, 90, 0]);
  });

  it('maps a point seen on the folded device back to the flat device', () => {
    const perspective = 1600;
    for (const tilt of [0, 25, 60]) {
      for (const [x, y] of [[0, 0], [120, -300], [-80, 250], [200, 10], [-150, -5]]) {
        const seen = foldPoint(x, y, tilt, perspective);
        const flat = unfoldPoint(seen.x, seen.y, tilt, perspective);
        expect(flat.x).toBeCloseTo(x, 6);
        expect(flat.y).toBeCloseTo(y, 6);
      }
    }
  });

  it('draws the folded halves narrower across the hinge and larger at their outer edges', () => {
    const edge = foldPoint(100, 300, 25, 1600);
    expect(Math.abs(edge.y)).toBeLessThan(300);  // foreshortened
    expect(edge.x).toBeGreaterThan(100);  // nearer the viewer
    expect(foldPoint(100, 0, 25, 1600)).toEqual({ x: 100, y: 0 });  // the hinge stays put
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
