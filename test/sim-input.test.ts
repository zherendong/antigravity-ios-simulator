import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { SimInputStatusParser } from '../src/driver/sim-input.js';
import { SimulatorWsHub } from '../src/server/ws-hub.js';

const UDID = '9245B25D-76EC-4EA1-8E72-3CC65B2F6BDD';
const tick = (ms = 40) => new Promise((r) => setTimeout(r, ms));

describe('SimInputStatusParser', () => {
  it('reports touchscreen availability from split lines and ignores anything else', () => {
    const seen: boolean[] = [];
    const parser = new SimInputStatusParser((v) => seen.push(v));
    parser.push('touchscreen y');
    parser.push('es\nnoise\ntouchscreen no\n');
    expect(seen).toEqual([true, false]);
  });
});

function setup(ready: boolean) {
  const helperCalls: string[] = [];
  const backendCalls: string[] = [];
  const session = {
    udid: UDID,
    touchscreenReady: ready,
    down: (x: number, y: number) => void helperCalls.push(`down ${x.toFixed(3)},${y.toFixed(3)}`),
    move: (x: number, y: number) => void helperCalls.push(`move ${x.toFixed(3)},${y.toFixed(3)}`),
    up: (x: number, y: number) => void helperCalls.push(`up ${x.toFixed(3)},${y.toFixed(3)}`),
    stop: () => void helperCalls.push('stop'),
  };
  const manager = {
    getActiveUdid: () => UDID,
    getActiveDevice: () => ({ udid: UDID, state: 'Booted', screenPoints: { width: 440, height: 956, scale: 3 } }),
    getBackend: () => ({
      capabilities: { kind: 'axe', label: 'test' },
      tap: async (_u: string, x: number, y: number) => void backendCalls.push(`tap ${x},${y}`),
      swipe: async () => void backendCalls.push('swipe'),
    }),
    coordinator: { recordHumanStep() {} },
    ensureLogStream() {},
    stopLogStream() {},
    refreshDevices: async () => [],
    startVideoStream: () => null,
    startFrameStream: () => ({ stop() {} }),
    startSimInput: () => session,
  };
  return { hub: new SimulatorWsHub(manager as any), helperCalls, backendCalls };
}

async function connect(hub: SimulatorWsHub) {
  const ws = new WebSocket(hub.getWsUrl()!);
  await new Promise((r) => ws.once('open', r));
  return ws;
}
const touch = (ws: WebSocket, phase: string, x: number, y: number) =>
  ws.send(JSON.stringify({ type: 'touch', phase, x, y, expectedUdid: UDID, seq: 1 }));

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
