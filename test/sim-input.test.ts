import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { SimInputStatusParser } from '../src/driver/sim-input.js';
import { toPanelPoint, turnDevice, type UIKitOrientation } from '../src/shared/orientation.js';
import { SimulatorWsHub } from '../src/server/ws-hub.js';

const UDID = '9245B25D-76EC-4EA1-8E72-3CC65B2F6BDD';
const tick = (ms = 40) => new Promise((r) => setTimeout(r, ms));

describe('SimInputStatusParser', () => {
  it('reports services and orientation from split lines and ignores anything else', () => {
    const seen: string[] = [];
    const parser = new SimInputStatusParser((status) =>
      seen.push('ready' in status ? `${status.kind} ${status.ready}` : `${status.kind} ${status.orientation}`),
    );
    parser.push('touchscreen y');
    parser.push('es\nnoise\nbuttons yes\ndevice 3\norienta');
    parser.push('tion 3\norientation 9\ndevice 6\ntouchscreen no\n');
    expect(seen).toEqual(['touchscreen true', 'buttons true', 'device 3', 'orientation 3', 'touchscreen false']);
  });
});

describe('turnDevice', () => {
  it('cycles through all four orientations in either direction', () => {
    const left: UIKitOrientation[] = [1];
    const right: UIKitOrientation[] = [1];
    for (let i = 0; i < 4; i++) {
      left.push(turnDevice(left[i], 'left'));
      right.push(turnDevice(right[i], 'right'));
    }
    expect(left).toEqual([1, 3, 2, 4, 1]);  // counter-clockwise: top to the left, upside down, top to the right
    expect(right).toEqual([1, 4, 2, 3, 1]);
  });
});

describe('toPanelPoint', () => {
  // A point near the upright screen's top-left corner, and where that corner is on the portrait panel.
  const cases: Array<[UIKitOrientation | null, { x: number; y: number }]> = [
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

function setup(ready: boolean, buttonsReady = ready, interfaceOrientation: UIKitOrientation | null = 1) {
  const helperCalls: string[] = [];
  const backendCalls: string[] = [];
  let callbacks: { onOrientation?: (device: UIKitOrientation | null, screen: UIKitOrientation | null) => void } = {};
  const session = {
    udid: UDID,
    touchscreenReady: ready,
    buttonsReady,
    interfaceOrientation,
    deviceOrientation: interfaceOrientation,
    orientDevice: (to: number) => void helperCalls.push(`orient ${to}`),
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
  const report = (device: UIKitOrientation, screen: UIKitOrientation) => {
    session.deviceOrientation = device;
    session.interfaceOrientation = screen;
    callbacks.onOrientation?.(device, screen);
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

  it('rotates through the helper, tells the panes both orientations, and resolves once the app follows', async () => {
    const made = setup(true);
    hub = made.hub;
    await hub.start();
    const ws = await connect(hub);
    const seen: unknown[] = [];
    ws.on('message', (data, isBinary) => {
      const msg = isBinary ? null : JSON.parse(String(data));
      if (msg?.type === 'orientation') seen.push(msg);
    });
    const rotated = hub.rotate(UDID, 3);
    setTimeout(() => made.report(3, 3), 60);
    expect(await rotated).toBe('landscape');
    expect(made.helperCalls).toEqual(['orient 3']);
    expect(made.backendCalls).toEqual(['live landscape']);
    expect(hub.deviceOrientation(UDID)).toBe(3);
    await tick();
    expect(seen).toEqual([{ type: 'orientation', udid: UDID, device: 3, screen: 3 }]);
    ws.close();
  });

  it('sends the newest orientation to a pane that connects later', async () => {
    const made = setup(true);
    hub = made.hub;
    await hub.start();
    const first = await connect(hub);
    made.report(2, 3);  // upside down: the app on screen stays in landscape
    const second = new WebSocket(hub.getWsUrl()!);
    const message = await new Promise<any>((resolve) =>
      second.on('message', (data, isBinary) => {
        const msg = isBinary ? null : JSON.parse(String(data));
        if (msg?.type === 'orientation') resolve(msg);
      }),
    );
    expect(message).toEqual({ type: 'orientation', udid: UDID, device: 2, screen: 3 });
    first.close();
    second.close();
  });

  it('reports the orientation the screen stayed in when the app on screen does not rotate', async () => {
    const made = setup(true);
    hub = made.hub;
    await hub.start();
    expect(await hub.rotate(UDID, 3)).toBe('portrait');
  }, 5000);

  it('does not wait for the screen when asked not to', async () => {
    const made = setup(true);
    hub = made.hub;
    await hub.start();
    const started = Date.now();
    expect(await hub.rotate(UDID, 4, false)).toBe('portrait');
    expect(Date.now() - started).toBeLessThan(200);
    expect(made.helperCalls).toEqual(['orient 4']);
  });

  it('leaves rotation to the driver for a simulator that is not active', async () => {
    const made = setup(true);
    hub = made.hub;
    await hub.start();
    expect(await hub.rotate('OTHER-UDID', 3)).toBeNull();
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
