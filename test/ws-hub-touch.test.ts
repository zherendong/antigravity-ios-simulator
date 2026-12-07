import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { extractTouchContact, extractTouchScreen } from '../src/driver/axe-backend.js';
import { SimulatorWsHub } from '../src/server/ws-hub.js';

const UDID = '9245B25D-76EC-4EA1-8E72-3CC65B2F6BDD';
const tick = (ms = 40) => new Promise((r) => setTimeout(r, ms));

function makeHub(backend: Record<string, any>) {
  const steps: any[] = [];
  const manager = {
    getActiveUdid: () => UDID,
    getActiveDevice: () => ({ udid: UDID, state: 'Shutdown' }), // no frame stream in these tests
    getDevicesCache: () => [],
    getCapabilities: () => ({ kind: 'axe', label: 'test' }),
    getBackend: () => ({ capabilities: { kind: 'axe', label: 'test', interactiveInput: true }, ...backend }),
    coordinator: { recordHumanStep: (s: any) => steps.push(s) },
    ensureLogStream() {},
    stopLogStream() {},
    startVideoStream: () => null,
    startFrameStream: () => ({ stop() {} }),
  };
  return { hub: new SimulatorWsHub(manager as any), steps };
}

async function connect(hub: SimulatorWsHub) {
  const ws = new WebSocket(hub.getWsUrl()!);
  const acks: any[] = [];
  ws.on('message', (data, isBinary) => {
    if (isBinary) return;
    const msg = JSON.parse(String(data));
    if (msg.type === 'ack') acks.push(msg);
  });
  await new Promise((r) => ws.once('open', r));
  return { ws, acks };
}

const touch = (ws: WebSocket, phase: string, x: number, y: number, expectedUdid = UDID) =>
  ws.send(JSON.stringify({ type: 'touch', phase, x, y, expectedUdid, seq: 1 }));

describe('SimulatorWsHub live touch', () => {
  let hub: SimulatorWsHub | null = null;
  afterEach(() => {
    hub?.close();
    hub = null;
  });

  function liveBackend(calls: string[], opts: { slowFirstMove?: boolean } = {}) {
    let release: (() => void) | null = null;
    let first = true;
    const backend = {
      touchDown: async (_u: string, x: number, y: number) => (calls.push(`down ${x},${y}`), 'C1'),
      touchMove: async (_u: string, c: string, x: number, y: number) => {
        calls.push(`move ${c} ${x},${y}`);
        if (opts.slowFirstMove && first) {
          first = false;
          await new Promise<void>((r) => (release = r));
        }
      },
      touchUp: async (_u: string, c: string, x: number, y: number) => void calls.push(`up ${c} ${x},${y}`),
      tap: async (_u: string, x: number, y: number) => void calls.push(`tap ${x},${y}`),
      swipe: async (_u: string, ...a: number[]) => void calls.push(`swipe ${a.slice(0, 4).join(',')}`),
    };
    return { backend, release: () => release?.() };
  }

  it('replays quick taps and flicks as one tap or swipe even when live touch is available', async () => {
    const calls: string[] = [];
    hub = makeHub(liveBackend(calls).backend).hub;
    await hub.start();
    const { ws } = await connect(hub);
    touch(ws, 'down', 100, 100);
    touch(ws, 'up', 101, 101);
    await tick();
    touch(ws, 'down', 200, 800);
    touch(ws, 'move', 200, 600);
    touch(ws, 'up', 200, 300);
    await tick();
    expect(calls).toEqual(['tap 101,101', 'swipe 200,800,200,300']);
    ws.close();
  });

  it('goes live for a held drag: finger down at the press point, newest positions only, lift after queued moves', async () => {
    const calls: string[] = [];
    const live = liveBackend(calls, { slowFirstMove: true });
    const made = makeHub(live.backend);
    hub = made.hub;
    await hub.start();
    const { ws, acks } = await connect(hub);

    touch(ws, 'down', 200, 800);
    touch(ws, 'move', 200, 790);
    await tick(160); // past the hold threshold: live, catching up to 790
    for (const y of [700, 650, 600, 550]) touch(ws, 'move', 200, y); // first live move is slow: only the newest two wait
    touch(ws, 'up', 200, 500);
    await tick();
    live.release();
    await tick();

    expect(calls[0]).toBe('down 200,800');
    expect(calls[1]).toBe('move C1 200,790');
    expect(calls.at(-1)).toBe('up C1 200,500');
    expect(calls.filter((c) => c.startsWith('move')).length).toBeLessThanOrEqual(3);
    expect(calls).not.toContain('swipe 200,800,200,500');
    expect(acks.at(-1)).toMatchObject({ ok: true });
    expect(made.steps.at(-1)).toMatchObject({ kind: 'swipe' });
    ws.close();
  });

  it('turns a held finger without movement into a real long press', async () => {
    const calls: string[] = [];
    hub = makeHub(liveBackend(calls).backend).hub;
    await hub.start();
    const { ws } = await connect(hub);
    touch(ws, 'down', 120, 400);
    await tick(300);
    touch(ws, 'up', 121, 400);
    await tick();
    expect(calls).toEqual(['down 120,400', 'up C1 121,400']);
    ws.close();
  });

  it('replays the gesture as a tap or swipe when the driver has no live touch', async () => {
    const calls: any[] = [];
    const backend = {
      tap: async (_u: string, x: number, y: number) => void calls.push(['tap', x, y]),
      swipe: async (_u: string, ...args: number[]) => void calls.push(['swipe', ...args.slice(0, 4)]),
    };
    hub = makeHub(backend).hub;
    await hub.start();
    const { ws } = await connect(hub);
    touch(ws, 'down', 100, 100);
    touch(ws, 'move', 102, 103);
    touch(ws, 'up', 102, 103);
    touch(ws, 'down', 100, 800);
    touch(ws, 'move', 100, 500);
    touch(ws, 'up', 100, 300);
    await tick();
    expect(calls).toEqual([
      ['tap', 102, 103],
      ['swipe', 100, 800, 100, 300],
    ]);
    ws.close();
  });

  it('ignores a finger down aimed at a different simulator', async () => {
    const calls: string[] = [];
    hub = makeHub({ touchDown: async () => (calls.push('down'), 'C1') }).hub;
    await hub.start();
    const { ws, acks } = await connect(hub);
    touch(ws, 'down', 10, 10, 'OTHER-UDID');
    await tick();
    expect(calls).toEqual([]);
    expect(acks[0]).toMatchObject({ ok: false, stale: true });
    ws.close();
  });

  it('lifts the finger when the pane disconnects mid-gesture', async () => {
    const calls: string[] = [];
    hub = makeHub({
      touchDown: async () => 'C9',
      touchMove: async () => {},
      touchUp: async (_u: string, c: string) => void calls.push(`up ${c}`),
    }).hub;
    await hub.start();
    const { ws } = await connect(hub);
    touch(ws, 'down', 50, 50);
    await tick(160);
    touch(ws, 'move', 50, 200);
    await tick();
    ws.close();
    await tick(80);
    expect(calls).toEqual(['up C9']);
  });

  it('announces live touch in its hello so panes can fall back to tap/swipe on older servers', async () => {
    hub = makeHub({}).hub;
    await hub.start();
    const ws = new WebSocket(hub.getWsUrl()!);
    const hello = await new Promise<any>((resolve) => ws.once('message', (d) => resolve(JSON.parse(String(d)))));
    expect(hello).toMatchObject({ type: 'hello', features: { touch: true } });
    ws.close();
  });

  it('reads the AXe contact token and rejects unsafe values', () => {
    expect(extractTouchContact({ data: { result: { token: 'AF33F023-43F4-486D-B683-FB510488492F' } } })).toBe(
      'AF33F023-43F4-486D-B683-FB510488492F',
    );
    expect(extractTouchContact({ data: { result: { token: 'x; rm -rf /' } } })).toBeNull();
    expect(extractTouchContact({ data: { result: {} } })).toBeNull();
  });

  it('reads the touched screen from both AXe receipt shapes', () => {
    const uuid = 'E6178384-4274-420D-9FC3-09E2CBA33DD8';
    expect(extractTouchScreen({ data: { result: { screen: { id: 1, uuid } } } })).toEqual({ id: 1, uuid });
    expect(extractTouchScreen({ data: { result: { context: { screenID: 1, screenUUID: uuid } } } })).toEqual({ id: 1, uuid });
    expect(extractTouchScreen({ data: { result: { screen: { id: 1, uuid: '1; rm -rf /' } } } })).toBeNull();
  });
});
