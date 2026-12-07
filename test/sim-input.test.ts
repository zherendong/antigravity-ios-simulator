import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { SimInputStatusParser, toPanelPoint, type InterfaceOrientation } from '../src/driver/sim-input.js';
import { SimulatorWsHub } from '../src/server/ws-hub.js';

const UDID = '9245B25D-76EC-4EA1-8E72-3CC65B2F6BDD';
const tick = (ms = 40) => new Promise((r) => setTimeout(r, ms));

describe('SimInputStatusParser', () => {
  it('reports services and orientation from split lines and ignores anything else', () => {
    const seen: string[] = [];
    const parser = new SimInputStatusParser((status) =>
      seen.push(status.kind === 'orientation' ? `orientation ${status.orientation}` : `${status.kind} ${status.ready}`),
    );
    parser.push('touchscreen y');
    parser.push('es\nnoise\nbuttons yes\norienta');
    parser.push('tion 3\norientation 9\ntouchscreen no\n');
    expect(seen).toEqual(['touchscreen true', 'buttons true', 'orientation 3', 'touchscreen false']);
  });
});

describe('toPanelPoint', () => {
  // A point near the upright screen's top-left corner, and where that corner is on the portrait panel.
  const cases: Array<[InterfaceOrientation | null, { x: number; y: number }]> = [
    [null, { x: 0.1, y: 0.2 }],
    [1, { x: 0.1, y: 0.2 }],
    [2, { x: 0.9, y: 0.8 }],
    [3, { x: 0.8, y: 0.1 }],  // top of the device on the left: the upright top-left is the panel's top-right
    [4, { x: 0.2, y: 0.9 }],  // top of the device on the right: the upright top-left is the panel's bottom-left
  ];
  for (const [orientation, expected] of cases) {
    it(`maps the upright screen to the panel in orientation ${orientation}`, () => {
      const p = toPanelPoint(0.1, 0.2, orientation);
      expect(p.x).toBeCloseTo(expected.x);
      expect(p.y).toBeCloseTo(expected.y);
    });
  }
});

function setup(ready: boolean, buttonsReady = ready, interfaceOrientation: InterfaceOrientation | null = 1) {
  const helperCalls: string[] = [];
  const backendCalls: string[] = [];
  let callbacks: { onOrientation?: (o: InterfaceOrientation) => void } = {};
  const session = {
    udid: UDID,
    touchscreenReady: ready,
    buttonsReady,
    interfaceOrientation,
    rotate: (to: string) => void helperCalls.push(`rotate ${to}`),
    down: (x: number, y: number) => void helperCalls.push(`down ${x.toFixed(3)},${y.toFixed(3)}`),
    move: (x: number, y: number) => void helperCalls.push(`move ${x.toFixed(3)},${y.toFixed(3)}`),
    up: (x: number, y: number) => void helperCalls.push(`up ${x.toFixed(3)},${y.toFixed(3)}`),
    pressHome: () => void helperCalls.push('home'),
    stop: () => void helperCalls.push('stop'),
  };
  const manager = {
    getActiveUdid: () => UDID,
    getActiveDevice: () => ({ udid: UDID, state: 'Booted', screenPoints: { width: 440, height: 956, scale: 3 } }),
    getDevicesCache: () => [],
    getBackend: () => ({
      capabilities: { kind: 'axe', label: 'test' },
      tap: async (_u: string, x: number, y: number) => void backendCalls.push(`tap ${x},${y}`),
      swipe: async () => void backendCalls.push('swipe'),
      pressButton: async (_u: string, button: string) => void backendCalls.push(`button ${button}`),
    }),
    setLiveOrientation: (_u: string, o: string) => {
      backendCalls.push(`live ${o}`);
      return true;
    },
    coordinator: { recordHumanStep() {} },
    ensureLogStream() {},
    stopLogStream() {},
    refreshDevices: async () => [],
    startVideoStream: () => null,
    startFrameStream: () => ({ stop() {} }),
    startSimInput: (c: typeof callbacks) => {
      callbacks = c;
      return session;
    },
  };
  const report = (o: InterfaceOrientation) => {
    session.interfaceOrientation = o;
    callbacks.onOrientation?.(o);
  };
  return { hub: new SimulatorWsHub(manager as any), helperCalls, backendCalls, report };
}

async function connect(hub: SimulatorWsHub) {
  const ws = new WebSocket(hub.getWsUrl()!);
  await new Promise((r) => ws.once('open', r));
  return ws;
}
const touch = (ws: WebSocket, phase: string, x: number, y: number) =>
  ws.send(JSON.stringify({ type: 'touch', phase, x, y, expectedUdid: UDID, seq: 1 }));
const press = (ws: WebSocket, button: string) =>
  ws.send(JSON.stringify({ type: 'button', button, expectedUdid: UDID, seq: 2 }));

describe('SimulatorWsHub with the in-simulator touch helper', () => {
  let hub: SimulatorWsHub | null = null;
  afterEach(() => {
    hub?.close();
    hub = null;
  });

  it('sends every phase straight to the helper, normalized to the screen size', async () => {
    const made = setup(true);
    hub = made.hub;
    await hub.start();
    const ws = await connect(hub);
    touch(ws, 'down', 220, 478);
    touch(ws, 'move', 220, 239);
    touch(ws, 'up', 220, 0);
    await tick();
    expect(made.helperCalls).toEqual(['down 0.500,0.500', 'move 0.500,0.250', 'up 0.500,0.000']);
    expect(made.backendCalls).toEqual([]);
    ws.close();
  });

  it('uses the AXe path while the helper has no touchscreen yet', async () => {
    const made = setup(false);
    hub = made.hub;
    await hub.start();
    const ws = await connect(hub);
    touch(ws, 'down', 100, 100);
    touch(ws, 'up', 101, 100);
    await tick();
    expect(made.helperCalls).toEqual([]);
    expect(made.backendCalls).toEqual(['tap 101,100']);
    ws.close();
  });

  it('reads touches in the landscape screen the pane shows when the app on screen is landscape', async () => {
    const made = setup(true, true, 3);
    hub = made.hub;
    await hub.start();
    const ws = await connect(hub);
    touch(ws, 'down', 95.6, 44);  // 10% across and 10% down the 956x440 landscape screen
    touch(ws, 'up', 95.6, 44);
    await tick();
    expect(made.helperCalls).toEqual(['down 0.900,0.100', 'up 0.900,0.100']);
    ws.close();
  });

  it('rotates through the helper and resolves once the app on screen follows', async () => {
    const made = setup(true);
    hub = made.hub;
    await hub.start();
    const ws = await connect(hub);
    const rotated = hub.rotate(UDID, 'landscape');
    setTimeout(() => made.report(3), 60);
    expect(await rotated).toBe('landscape');
    expect(made.helperCalls).toEqual(['rotate landscape']);
    expect(made.backendCalls).toEqual(['live landscape']);
    ws.close();
  });

  it('reports the orientation the screen stayed in when the app on screen does not rotate', async () => {
    const made = setup(true);
    hub = made.hub;
    await hub.start();
    expect(await hub.rotate(UDID, 'landscape')).toBe('portrait');
    expect(hub.deviceOrientation(UDID)).toBe('landscape');  // the next toggle turns the device back
  }, 5000);

  it('leaves rotation to the driver for a simulator that is not active', async () => {
    const made = setup(true);
    hub = made.hub;
    await hub.start();
    expect(await hub.rotate('OTHER-UDID', 'landscape')).toBeNull();
    expect(made.helperCalls).toEqual([]);
  });

  it('presses Home through the helper and leaves other buttons to AXe', async () => {
    const made = setup(true);
    hub = made.hub;
    await hub.start();
    const ws = await connect(hub);
    press(ws, 'home');
    press(ws, 'lock');
    await tick();
    expect(made.helperCalls).toEqual(['home']);
    expect(made.backendCalls).toEqual(['button lock']);
    ws.close();
  });

  it('presses Home through AXe while the helper has no button service yet', async () => {
    const made = setup(true, false);
    hub = made.hub;
    await hub.start();
    const ws = await connect(hub);
    press(ws, 'home');
    await tick();
    expect(made.helperCalls).toEqual([]);
    expect(made.backendCalls).toEqual(['button home']);
    ws.close();
  });

  it('lifts a direct finger when the pane disconnects, and stops the helper when no pane is left', async () => {
    const made = setup(true);
    hub = made.hub;
    await hub.start();
    const ws = await connect(hub);
    touch(ws, 'down', 44, 95.6);
    await tick();
    ws.close();
    await tick(80);
    expect(made.helperCalls).toEqual(['down 0.100,0.100', 'up 0.100,0.100', 'stop']);
  });
});
