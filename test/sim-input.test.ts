import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { SimulatorClaims } from '../src/driver/simulator-claim.js';
import { SimInputStatusParser } from '../src/driver/sim-input.js';
import { foldPositionAt } from '../src/shared/types.js';
import { fromPanelRect, isLandscape, toPanelPoint, turnDevice, type UIKitOrientation } from '../src/shared/orientation.js';
import { SimulatorWsHub } from '../src/server/ws-hub.js';
import type { VideoStreamCallbacks } from '../src/driver/backend.js';

const UDID = '9245B25D-76EC-4EA1-8E72-3CC65B2F6BDD';
const tick = (ms = 40) => new Promise((r) => setTimeout(r, ms));

describe('SimInputStatusParser', () => {
  it('reports services and orientation from split lines and ignores anything else', () => {
    const seen: string[] = [];
    const parser = new SimInputStatusParser((status) =>
      seen.push(
        'ready' in status
          ? `${status.kind} ${status.ready}`
          : 'degrees' in status
            ? `hinge ${status.degrees}`
            : `${status.kind} ${status.orientation}`,
      ),
    );
    parser.push('touchscreen y');
    parser.push('es\nnoise\nkeyboard yes\nbuttons yes\ndevice 3\norienta');
    parser.push('tion 3\norientation 9\ndevice 6\ntouchscreen no\naccessibility yes\nfold yes\nhinge 87\ndisplay inner 2007x2853\n');
    expect(seen).toEqual([
      'touchscreen true', 'keyboard true', 'buttons true', 'device 3', 'orientation 3', 'touchscreen false', 'accessibility true',
      'fold true', 'hinge 87',
    ]);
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

describe('fromPanelRect', () => {
  const panel = { width: 669, height: 951 };
  for (const orientation of [null, 1, 2, 3, 4] as const) {
    it(`brings back a rectangle that toPanelPoint put on the panel in orientation ${orientation}`, () => {
      const upright = isLandscape(orientation) ? { width: panel.height, height: panel.width } : panel;
      const rect = { x: 100, y: 40, width: 60, height: 20 };
      const corners = [
        toPanelPoint(rect.x / upright.width, rect.y / upright.height, orientation),
        toPanelPoint((rect.x + rect.width) / upright.width, (rect.y + rect.height) / upright.height, orientation),
      ].map((p) => ({ x: p.x * panel.width, y: p.y * panel.height }));
      const onPanel = {
        x: Math.min(corners[0].x, corners[1].x),
        y: Math.min(corners[0].y, corners[1].y),
        width: Math.abs(corners[0].x - corners[1].x),
        height: Math.abs(corners[0].y - corners[1].y),
      };
      const back = fromPanelRect(onPanel, orientation, panel);
      for (const key of ['x', 'y', 'width', 'height'] as const) expect(back[key]).toBeCloseTo(rect[key]);
    });
  }
});

function setup(
  ready: boolean, buttonsReady = ready, interfaceOrientation: UIKitOrientation | null = 1, keyboardReady = ready,
  hubOptions: { idleHelperMs?: number; paneLingerMs?: number; claims?: any } = {},
) {
  const helperCalls: string[] = [];
  const backendCalls: string[] = [];
  const videoStreams: { screen?: string; callbacks: VideoStreamCallbacks; stopped: boolean; keyframesAsked: number; scales: number[] }[] = [];
  const logStreams: { onEntry: (entry: any) => void; includeSystem: boolean }[] = [];
  let screenReads = 0;
  const pausedCalls: boolean[] = [];
  let callbacks: {
    onOrientation?: (device: UIKitOrientation | null, screen: UIKitOrientation | null) => void;
    onHinge?: (degrees: number) => void;
    onExit?: () => void;
  } = {};
  let inputStarts = 0;
  let imageStreams = 0;
  // A stand-in for SpringBoard: it lights the inner screen once the hinge opens to 100 degrees and the cover once it
  // closes to 80 (unless told to ignore that many moves). The manager learns it through refreshFoldScreens.
  let lit: 'cover' | 'inner' = 'cover';
  let known: 'cover' | 'inner' | null = null;
  let foldHinge = 0;
  // `stuck`: no hinge move switches screens; putting the device to sleep and waking it does. `decideMs`: a move that
  // switches lights both screens, and SpringBoard moves to the new one this long after the hinge stops.
  // `betweenPick`: the screen a move ending between 80 and 100 degrees leaves SpringBoard on (none: it stays).
  // `wakeLightMs`: after a wake, the screen the hinge calls for lights this long after.
  const springBoard = { opensIgnored: 0, closesIgnored: 0, stuck: false, decideMs: 0, betweenPick: null as 'cover' | 'inner' | null, wakeLightMs: 0 };
  let bothLit = false;
  let deciding: ReturnType<typeof setTimeout> | null = null;
  const switchTo = (screen: 'cover' | 'inner') => {
    if (!springBoard.decideMs) {
      lit = screen;
      return;
    }
    bothLit = true;
    deciding = setTimeout(() => {
      lit = screen;
      bothLit = false;
      deciding = null;
    }, springBoard.decideMs);
  };
  let asleep = false;
  let screenInUse = 'cover';
  const session = {
    udid: UDID,
    touchscreenReady: ready,
    buttonsReady,
    interfaceOrientation,
    deviceOrientation: interfaceOrientation,
    orientDevice: (to: number) => void helperCalls.push(`orient ${to}`),
    down: (x: number, y: number, edge?: boolean) => void helperCalls.push(`down ${x.toFixed(3)},${y.toFixed(3)}${edge ? ' edge' : ''}`),
    move: (x: number, y: number) => void helperCalls.push(`move ${x.toFixed(3)},${y.toFixed(3)}`),
    up: (x: number, y: number) => void helperCalls.push(`up ${x.toFixed(3)},${y.toFixed(3)}`),
    twoFingers: (phase: string, a: { x: number; y: number }, b: { x: number; y: number }) =>
      void helperCalls.push(`${phase}2 ${a.x.toFixed(3)},${a.y.toFixed(3)} ${b.x.toFixed(3)},${b.y.toFixed(3)}`),
    keyboardReady,
    key: (usage: number, down: boolean) => void helperCalls.push(`key ${usage} ${down ? 'down' : 'up'}`),
    text: (text: string) => void helperCalls.push(`text ${text}`),
    pressButton: (button: string, holdMs?: number) => {
      helperCalls.push(`button ${button} ${holdMs}`);
      if (button !== 'lock') return;
      asleep = !asleep;
      if (!asleep) {
        springBoard.stuck = false;
        const woken: 'cover' | 'inner' = (session.hinge ?? 0) >= 90 ? 'inner' : 'cover';  // a wake lights the screen the hinge calls for
        if (springBoard.wakeLightMs) setTimeout(() => (lit = woken), springBoard.wakeLightMs);
        else lit = woken;
      }
    },
    stop: () => void helperCalls.push('stop'),
    foldReady: false,
    display: null as { name: 'cover' | 'inner'; width: number; height: number } | null,
    hinge: null as number | null,
    setHinge: (degrees: number, ms?: number) => {
      helperCalls.push(`hinge ${degrees} ${ms}`);
      setTimeout(() => {
        session.hinge = degrees;
        callbacks.onHinge?.(degrees);
        if (deciding) clearTimeout(deciding);  // the hinge moved again: SpringBoard waits for it to stop
        deciding = null;
        bothLit = false;
        if (springBoard.stuck) return;
        if (degrees >= 100 && lit === 'cover') {
          if (springBoard.opensIgnored > 0) springBoard.opensIgnored--;
          else switchTo('inner');
        } else if (degrees <= 80 && lit === 'inner') {
          if (springBoard.closesIgnored > 0) springBoard.closesIgnored--;
          else switchTo('cover');
        } else if (degrees > 80 && degrees < 100 && springBoard.betweenPick && springBoard.betweenPick !== lit) {
          switchTo(springBoard.betweenPick);
        }
      }, 10);
    },
    useScreen: (screen: string) => {
      if (screen === screenInUse) return;  // as the helper session does
      screenInUse = screen;
      helperCalls.push(`screen ${screen}`);
    },
    appAccessibility: null as boolean | null,
    enableAppAccessibility: () => {
      helperCalls.push('accessibility on');
      setTimeout(() => (session.appAccessibility = true), 10);
    },
  };
  const manager = {
    getActiveUdid: () => UDID,
    getActiveDevice: () => ({ udid: UDID, state: 'Booted', screenPoints: { width: 440, height: 956, scale: 3 } }),
    getDevicesCache: () => [],
    getCapabilities: () => ({ kind: 'axe', label: 'test' }),
    getBackend: () => ({
      capabilities: { kind: 'axe', label: 'test', interactiveInput: true },
      tap: async (_u: string, x: number, y: number) => void backendCalls.push(`tap ${x},${y}`),
      swipe: async () => void backendCalls.push('swipe'),
      pressButton: async (_u: string, button: string) => void backendCalls.push(`button ${button}`),
      typeText: async (_u: string, text: string) => void backendCalls.push(`type ${text}`),
      pressKey: async (_u: string, key: string) => void backendCalls.push(`key ${key}`),
    }),
    setLiveOrientation: (_u: string, o: number) => void backendCalls.push(`live ${o}`),
    coordinator: { recordHumanStep() {} },
    ensureLogStream: (onEntry: (entry: any) => void, includeSystem?: boolean) => void logStreams.push({ onEntry, includeSystem: includeSystem === true }),
    stopLogStream() {},
    refreshDevices: async () => [],
    // Video runs once a viewer that decodes H.264 connects; each start is noted with the screen it captures, and kept
    // so a test can send its format and frames.
    startVideoStream: (c: VideoStreamCallbacks, screen?: string, scale = 1) => {
      backendCalls.push(`video ${screen}`);
      const stream = { screen, callbacks: c, stopped: false, keyframesAsked: 0, scales: [scale] };
      videoStreams.push(stream);
      return {
        stop: () => void (stream.stopped = true),
        requestKeyframe: () => void stream.keyframesAsked++,
        setScale: (next: number) => void stream.scales.push(next),
        setPaused: (paused: boolean) => void pausedCalls.push(paused),
      };
    },
    foldScreen: () => known ?? 'cover',
    foldSettledAt: () => (bothLit ? null : Date.now()),
    foldState: () => (known ? { position: foldPositionAt(foldHinge), hinge: foldHinge, screen: known } : null),
    innerScreenTurn: () => 4,
    refreshFoldScreens: async () => {
      screenReads++;
      const changed = known !== lit;
      if (changed) backendCalls.push(`lit ${lit}`);
      known = lit;
      return changed;
    },
    setFoldHinge: (_u: string, degrees: number) => {
      const moved = Math.abs(foldHinge - degrees) >= 1;
      foldHinge = degrees;
      return moved;
    },
    startFrameStream: () => {
      imageStreams++;
      return { stop() {} };
    },
    startSimInput: (c: typeof callbacks) => {
      inputStarts++;
      callbacks = c;
      return session;
    },
  };
  const report = (device: UIKitOrientation, screen: UIKitOrientation) => {
    session.deviceOrientation = device;
    session.interfaceOrientation = screen;
    callbacks.onOrientation?.(device, screen);
  };
  return { hub: new SimulatorWsHub(manager as any, hubOptions), helperCalls, backendCalls, report, session, springBoard, videoStreams, logStreams, screenReads: () => screenReads,
    inputStarts: () => inputStarts, helperExits: () => callbacks.onExit?.(), imageStreams: () => imageStreams,
    pausedCalls: () => pausedCalls };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function connect(hub: SimulatorWsHub) {
  const ws = new WebSocket(hub.getWsUrl()!);
  await new Promise((r) => ws.once('open', r));
  return ws;
}
const touch = (ws: WebSocket, phase: string, x: number, y: number) =>
  ws.send(JSON.stringify({ type: 'touch', phase, x, y, expectedUdid: UDID, seq: 1 }));
const press = (ws: WebSocket, button: string) =>
  ws.send(JSON.stringify({ type: 'button', button, expectedUdid: UDID, seq: 2 }));
const send = (ws: WebSocket, message: object) => ws.send(JSON.stringify({ ...message, expectedUdid: UDID, seq: 3 }));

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

  it('marks a drag that starts at the screen edge, but not one in the middle', async () => {
    const made = setup(true);
    hub = made.hub;
    await hub.start();
    const ws = await connect(hub);
    touch(ws, 'down', 220, 950);  // on the home indicator, 6 pt above the bottom of 956
    touch(ws, 'up', 220, 600);
    touch(ws, 'down', 220, 478);
    touch(ws, 'up', 220, 300);
    await tick();
    expect(made.helperCalls.filter((c) => c.startsWith('down'))).toEqual(['down 0.500,0.994 edge', 'down 0.500,0.500']);
    ws.close();
  });

  it('never marks the agent taps as edge gestures, but marks its swipes from the edge', async () => {
    const made = setup(true);
    hub = made.hub;
    await hub.start();
    expect(await hub.tapDirect(UDID, 220, 950)).toBe(true);
    expect(await hub.swipeDirect(UDID, 220, 955, 220, 500, 50)).toBe(true);
    expect(made.helperCalls.filter((c) => c.startsWith('down'))).toEqual(['down 0.500,0.994', 'down 0.500,0.999 edge']);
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
    expect(made.backendCalls).toEqual(['live 3']);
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

  it('sends a two-finger gesture from the pane as finger pairs', async () => {
    const made = setup(true);
    hub = made.hub;
    await hub.start();
    const ws = await connect(hub);
    send(ws, { type: 'touch', phase: 'down', x: 176, y: 478, x2: 264, y2: 478 });
    send(ws, { type: 'touch', phase: 'move', x: 88, y: 478, x2: 352, y2: 478 });
    send(ws, { type: 'touch', phase: 'up', x: 88, y: 478, x2: 352, y2: 478 });
    await tick();
    expect(made.helperCalls).toEqual(['down2 0.400,0.500 0.600,0.500', 'move2 0.200,0.500 0.800,0.500', 'up2 0.200,0.500 0.800,0.500']);
    ws.close();
  });

  it('refuses a two-finger gesture while the helper has no touchscreen', async () => {
    const made = setup(false);
    hub = made.hub;
    await hub.start();
    const ws = await connect(hub);
    const reply = new Promise<any>((resolve) => ws.on('message', (data) => { const m = JSON.parse(String(data)); if (m.type === 'ack') resolve(m); }));
    send(ws, { type: 'touch', phase: 'down', x: 176, y: 478, x2: 264, y2: 478 });
    expect(await reply).toMatchObject({ ok: false, error: expect.stringContaining('Two-finger') });
    expect(made.helperCalls).toEqual([]);
    expect(made.backendCalls).toEqual([]);
    ws.close();
  });

  it('pinches out from a third of the reach to the full reach, turning on the way', async () => {
    const made = setup(true);
    hub = made.hub;
    expect(await hub.pinchDirect(UDID, 220, 478, 2, 90, 32)).toBe(true);
    // The screen's short side is 440 pt, so the fingers end 440/3 pt from the center; turned 90 degrees, vertically.
    expect(made.helperCalls[0]).toBe('down2 0.333,0.500 0.667,0.500');
    expect(made.helperCalls.at(-1)).toBe('up2 0.500,0.347 0.500,0.653');
  });

  it('folds a foldable open, half open and closed, waiting until the screen to expect is lit', async () => {
    const made = setup(true);
    hub = made.hub;
    made.session.foldReady = true;
    expect(await hub.fold(UDID, 180)).toEqual({ position: 'open', hinge: 180, screen: 'inner' });
    expect(await hub.fold(UDID, 130)).toEqual({ position: 'half_open', hinge: 130, screen: 'inner' });
    expect(await hub.fold(UDID, 0)).toEqual({ position: 'closed', hinge: 0, screen: 'cover' });
    expect(made.helperCalls.filter((c) => c.startsWith('hinge'))).toEqual(['hinge 180 500', 'hinge 130 500', 'hinge 0 500']);
    // Touches follow the lit screen, and closed, the device is held upright.
    expect(made.helperCalls.filter((c) => c.startsWith('screen') || c.startsWith('orient'))).toEqual(['screen inner', 'screen cover', 'orient 1']);
    expect(made.backendCalls.filter((c) => c.startsWith('lit'))).toEqual(['lit inner', 'lit cover']);
  });

  it('opens flat and back when SpringBoard keeps the cover after an open', async () => {
    const made = setup(true);
    hub = made.hub;
    made.session.foldReady = true;
    made.springBoard.opensIgnored = 1;
    expect(await hub.fold(UDID, 130)).toEqual({ position: 'half_open', hinge: 130, screen: 'inner' });
    expect(made.helperCalls.filter((c) => c.startsWith('hinge'))).toEqual(['hinge 130 500', 'hinge 180 300', 'hinge 130 300']);
  }, 10_000);

  it('closes shut and back when SpringBoard keeps the inner screen after a close', async () => {
    const made = setup(true);
    hub = made.hub;
    made.session.foldReady = true;
    await hub.fold(UDID, 180);
    made.springBoard.closesIgnored = 1;
    expect(await hub.fold(UDID, 60)).toEqual({ position: 'half_open', hinge: 60, screen: 'cover' });
    expect(made.helperCalls.filter((c) => c.startsWith('hinge'))).toEqual(['hinge 180 500', 'hinge 60 500', 'hinge 0 300', 'hinge 60 300']);
  }, 10_000);

  it('puts the device to sleep and wakes it, shut, when not even a fold all the way moves SpringBoard', async () => {
    const made = setup(true);
    hub = made.hub;
    made.session.foldReady = true;
    await hub.fold(UDID, 180);
    made.springBoard.stuck = true;
    expect(await hub.fold(UDID, 60)).toMatchObject({ position: 'half_open', screen: 'cover' });
    expect(made.helperCalls.filter((c) => c.startsWith('hinge') || c.startsWith('button'))).toEqual([
      'hinge 180 500',
      'hinge 60 500',
      'hinge 0 300',
      'button lock 50',
      'button lock 50',
      'hinge 60 300',
    ]);
    // Already shut, there is no further to fold: straight to sleep and wake.
    await hub.fold(UDID, 180);
    made.springBoard.stuck = true;
    made.helperCalls.length = 0;
    expect(await hub.fold(UDID, 0)).toMatchObject({ position: 'closed', screen: 'cover' });
    expect(made.helperCalls.filter((c) => c.startsWith('hinge') || c.startsWith('button'))).toEqual(['hinge 0 500', 'button lock 50', 'button lock 50']);
    // Waking moves SpringBoard, but the screen it moves to can light seconds later: the fold waits for it.
    await hub.fold(UDID, 180);
    made.springBoard.stuck = true;
    made.springBoard.wakeLightMs = 3500;
    expect(await hub.fold(UDID, 0)).toMatchObject({ position: 'closed', screen: 'cover' });
  }, 40_000);

  it("streams both of a foldable's screens all along, each frame naming its screen", async () => {
    const made = setup(true);
    hub = made.hub;
    await hub.start();
    const ws = new WebSocket(`${hub.getWsUrl()}&video=h264&screens=both`);
    const configs: any[] = [];
    const packets: Buffer[] = [];
    ws.on('message', (data, binary) => {
      if (binary) packets.push(data as Buffer);
      else if (JSON.parse(String(data)).type === 'video_config') configs.push(JSON.parse(String(data)));
    });
    await new Promise((r) => ws.once('open', r));
    made.session.foldReady = true;
    await hub.fold(UDID, 0);
    // Once the foldable's screens are read, both stream, and folds do not restart them.
    const running = () => made.videoStreams.filter((v) => !v.stopped);
    expect(running().map((v) => v.screen)).toEqual(['cover', 'inner']);
    const starts = made.videoStreams.length;
    await hub.fold(UDID, 180);
    await hub.fold(UDID, 0);
    expect(made.videoStreams.length).toBe(starts);
    // Each stream's format and frames name its screen (flags bits 1 and 2), and a viewer gets a stream from its
    // keyframe on.
    const [cover, inner] = running();
    inner.callbacks.onConfig({ codec: 'avc1.640034', width: 2007, height: 2853, description: 'AA==' });
    inner.callbacks.onChunk({ key: false, timestampUs: 1, data: Buffer.from([9]) });
    inner.callbacks.onChunk({ key: true, timestampUs: 2, data: Buffer.from([1]) });
    cover.callbacks.onChunk({ key: true, timestampUs: 3, data: Buffer.from([2]) });
    inner.callbacks.onChunk({ key: false, timestampUs: 4, data: Buffer.from([3]) });
    await tick();
    expect(configs.map((c) => [c.screen, c.width])).toEqual([['inner', 2007]]);
    expect(packets.map((p) => p[2 + p[1]])).toEqual([1 | 4, 1 | 2, 4]);
    ws.close();
  }, 20_000);

  it('holds a closed foldable upright while the hinge moves the app through the inner screen\'s orientation', async () => {
    const made = setup(true);
    hub = made.hub;
    await hub.start();
    const ws = await connect(hub);
    const seen: any[] = [];
    let lastFold: unknown;
    ws.on('message', (data) => {
      const m = JSON.parse(String(data));
      if (m.type === 'orientation') {
        seen.push([m.device, m.screen]);
        lastFold = m.fold;
      }
    });
    made.session.foldReady = true;
    await hub.fold(UDID, 0);
    made.report(null as any, 4);  // no device orientation; the app passes through the inner screen's
    await tick();
    expect(seen.at(-1)).toEqual([1, 4]);
    expect(lastFold).toBe('cover');  // the report names the screen it describes
    ws.close();
  });

  it('lets a newer fold take over from one still waiting for its screen', async () => {
    const made = setup(true);
    hub = made.hub;
    made.session.foldReady = true;
    await hub.fold(UDID, 180);
    made.springBoard.closesIgnored = 5;  // the first fold would wait and then nudge
    const first = hub.fold(UDID, 60);
    await sleep(700);
    made.springBoard.closesIgnored = 0;
    await hub.fold(UDID, 0);
    await first;
    // The first fold neither nudged nor moved the hinge after the second.
    expect(made.helperCalls.filter((c) => c.startsWith('hinge'))).toEqual(['hinge 180 500', 'hinge 60 500', 'hinge 0 500']);
  }, 10_000);

  it('opens flat and back after a slider release that SpringBoard does not follow', async () => {
    const made = setup(true);
    hub = made.hub;
    made.session.foldReady = true;
    made.springBoard.opensIgnored = 3;  // a drag in small steps: SpringBoard keeps the cover
    for (const degrees of [80, 110, 140]) await hub.fold(UDID, degrees, true);
    await sleep(50);
    expect(await hub.fold(UDID, 140)).toMatchObject({ screen: 'inner' });
    expect(made.helperCalls.filter((c) => c.startsWith('hinge'))).toEqual([
      'hinge 80 150', 'hinge 110 150', 'hinge 140 150', 'hinge 140 120', 'hinge 180 300', 'hinge 140 300',
    ]);
  }, 10_000);

  it('waits for SpringBoard to pick the screen after a slider release, without folding further', async () => {
    const made = setup(true);
    hub = made.hub;
    made.session.foldReady = true;
    made.springBoard.decideMs = 1200;  // both screens lit until SpringBoard picks one, a second or so after the hinge stops
    for (const degrees of [80, 110, 140]) await hub.fold(UDID, degrees, true);
    expect(await hub.fold(UDID, 140)).toMatchObject({ screen: 'inner' });
    expect(made.helperCalls.filter((c) => c.startsWith('hinge'))).toEqual(['hinge 80 150', 'hinge 110 150', 'hinge 140 150', 'hinge 140 120']);
  }, 10_000);

  it('reports the screen SpringBoard settles on after a fold between 80 and 100 degrees', async () => {
    const made = setup(true);
    hub = made.hub;
    made.session.foldReady = true;
    await hub.fold(UDID, 60);
    made.springBoard.decideMs = 1200;
    made.springBoard.betweenPick = 'inner';  // both screens lit until SpringBoard moves to the inner one
    expect(await hub.fold(UDID, 95)).toMatchObject({ screen: 'inner' });
  }, 10_000);

  it('shares a recent read of the screens instead of reading back to back', async () => {
    const made = setup(true);
    hub = made.hub;
    made.session.foldReady = true;
    await hub.fold(UDID, 0);
    made.springBoard.decideMs = 1500;  // the fold's wait and the screen watch both read while SpringBoard decides
    const before = made.screenReads();
    const started = Date.now();
    expect(await hub.fold(UDID, 180)).toMatchObject({ screen: 'inner' });
    const perSecond = (made.screenReads() - before) / ((Date.now() - started) / 1000);
    expect(perSecond).toBeLessThanOrEqual(1000 / 200 + 1);
  }, 10_000);

  it('sends log lines in batches to panes that take them, and follows system processes only when asked', async () => {
    const made = setup(true);
    hub = made.hub;
    await hub.start();
    const got: Record<string, any[]> = { batched: [], single: [] };
    const open = async (name: string, url: string) => {
      const ws = new WebSocket(url);
      ws.on('message', (data, binary) => {
        const m = binary ? null : JSON.parse(String(data));
        if (m && (m.type === 'log' || m.type === 'logs')) got[name].push(m);
      });
      await new Promise((r) => ws.once('open', r));
      return ws;
    };
    const batched = await open('batched', `${hub.getWsUrl()}&logs=batched`);
    const single = await open('single', hub.getWsUrl()!);
    const stream = made.logStreams.at(-1)!;
    expect(stream.includeSystem).toBe(false);
    for (const message of ['a', 'b', 'c']) stream.onEntry({ ts: '', level: 'info', process: 'App', message, source: 'app' });
    await sleep(250);
    expect(got.batched.map((m) => [m.type, m.entries.map((e: any) => e.message)])).toEqual([['logs', ['a', 'b', 'c']]]);
    expect(got.single.map((m) => [m.type, m.entry.message])).toEqual([['log', 'a'], ['log', 'b'], ['log', 'c']]);
    hub.setLogScope(true);  // a pane turned on "All processes"
    expect(made.logStreams.at(-1)!.includeSystem).toBe(true);
    batched.close();
    single.close();
  });

  it("moves the hinge as a pane's slider is dragged, over the live connection", async () => {
    const made = setup(true);
    hub = made.hub;
    await hub.start();
    const ws = await connect(hub);
    made.session.foldReady = true;
    await hub.fold(UDID, 140);  // the pane shows the slider once the foldable's state is known
    made.helperCalls.length = 0;
    const acks: any[] = [];
    ws.on('message', (data) => {
      const m = JSON.parse(String(data));
      if (m.type === 'ack') acks.push(m);
    });
    for (const degrees of [130, 124, 118]) send(ws, { type: 'hinge', degrees });
    await sleep(100);
    expect(made.helperCalls.filter((c) => c.startsWith('hinge'))).toEqual(['hinge 130 150', 'hinge 124 150', 'hinge 118 150']);
    expect(acks.map((a) => a.ok)).toEqual([true, true, true]);
    ws.close();
  });

  it('reads the screens again when the screen not in use draws, at most once a second', async () => {
    const made = setup(true);
    hub = made.hub;
    await hub.start();
    const ws = new WebSocket(`${hub.getWsUrl()}&video=h264&screens=both`);
    await new Promise((r) => ws.once('open', r));
    made.session.foldReady = true;
    await hub.fold(UDID, 0);  // closed: the cover in use, both screens streaming
    const [cover, inner] = made.videoStreams.filter((v) => !v.stopped);
    (hub as any).stopScreenWatch();  // from here only drawing starts a read
    const reads: string[] = [];
    (hub as any).checkScreens = async (udid: string) => void reads.push(udid);
    cover.callbacks.onChunk({ key: false, timestampUs: 1, data: Buffer.from([1]) });  // the screen in use draws
    inner.callbacks.onChunk({ key: true, timestampUs: 2, data: Buffer.from([1]) });  // a keyframe a viewer asked for
    expect(reads).toEqual([]);
    inner.callbacks.onChunk({ key: false, timestampUs: 3, data: Buffer.from([1]) });  // the dark inner screen drew
    inner.callbacks.onChunk({ key: false, timestampUs: 4, data: Buffer.from([1]) });
    expect(reads).toEqual([UDID]);
    ws.close();
  });

  it('pauses a backed-up viewer and resumes it from one keyframe once it has drained', async () => {
    const made = setup(true);
    hub = made.hub;
    await hub.start();
    const ws = new WebSocket(`${hub.getWsUrl()}&video=h264&screens=both`);
    const flags: number[] = [];
    ws.on('message', (data, binary) => {
      if (binary) flags.push((data as Buffer)[2 + (data as Buffer)[1]]);
    });
    await new Promise((r) => ws.once('open', r));
    await tick();
    const cover = made.videoStreams.find((v) => !v.stopped && v.screen === 'cover')!;
    cover.callbacks.onChunk({ key: true, timestampUs: 1, data: Buffer.from([1]) });
    await tick();
    // The pane stops draining: the server's socket for it holds more than half a megabyte.
    const original = Object.getOwnPropertyDescriptor(WebSocket.prototype, 'bufferedAmount')!;
    let buffered = 600 * 1024;
    Object.defineProperty(WebSocket.prototype, 'bufferedAmount', { configurable: true, get: () => buffered });
    try {
      const asked = cover.keyframesAsked;
      for (let i = 0; i < 10; i++) cover.callbacks.onChunk({ key: false, timestampUs: 2 + i, data: Buffer.from([2]) });
      await tick();
      expect(cover.keyframesAsked).toBe(asked);  // no keyframe for each frame dropped
      buffered = 0;
      await sleep(120);
      expect(cover.keyframesAsked).toBe(asked + 1);  // drained: one keyframe to resume from
      cover.callbacks.onChunk({ key: false, timestampUs: 20, data: Buffer.from([3]) });
      cover.callbacks.onChunk({ key: true, timestampUs: 21, data: Buffer.from([4]) });
      await tick();
    } finally {
      Object.defineProperty(WebSocket.prototype, 'bufferedAmount', original);
    }
    expect(flags).toEqual([1 | 2, 1 | 2]);  // the first keyframe, then the one it resumed from
    ws.close();
  });

  it('stops the input helper a while after a tool last used it, while no pane is open', async () => {
    const made = setup(true, true, 1, true, { idleHelperMs: 300 });
    hub = made.hub;
    await hub.start();
    await hub.interfaceOrientation(UDID);  // a tool starts the helper
    expect(made.inputStarts()).toBe(1);
    await sleep(150);
    await hub.interfaceOrientation(UDID);  // and uses it again before it idles out
    await sleep(250);
    expect(made.helperCalls).not.toContain('stop');
    await sleep(200);
    expect(made.helperCalls).toContain('stop');
    // With a pane open it keeps running.
    const ws = await connect(hub);
    made.helperCalls.length = 0;
    await sleep(500);
    expect(made.helperCalls).not.toContain('stop');
    ws.close();
  });

  it("reads a foldable's screens before starting its video, so it starts as two streams", async () => {
    const made = setup(true);
    hub = made.hub;
    await hub.start();
    const ws = new WebSocket(`${hub.getWsUrl()}&video=h264&screens=both`);
    await new Promise((r) => ws.once('open', r));
    await tick();
    expect(made.videoStreams.map((v) => v.screen)).toEqual(['cover', 'inner']);
    ws.close();
  });

  it('starts the input and video helpers again when they stop on their own while a pane is open', async () => {
    const made = setup(true);
    hub = made.hub;
    await hub.start();
    const ws = new WebSocket(`${hub.getWsUrl()}&video=h264&screens=both`);
    await new Promise((r) => ws.once('open', r));
    await tick();
    const starts = made.inputStarts();
    made.helperExits();
    await sleep(1200);
    expect(made.inputStarts()).toBe(starts + 1);
    // A video stream that fails falls back to image frames, then to video again.
    const streams = made.videoStreams.length;
    const images = made.imageStreams();
    made.videoStreams.at(-1)!.callbacks.onError(new Error('helper stopped'));
    expect(made.imageStreams()).toBe(images + 1);
    await sleep(1200);
    expect(made.videoStreams.length).toBeGreaterThan(streams);
    expect(made.videoStreams.at(-1)!.stopped).toBe(false);
    ws.close();
  }, 10_000);

  it('encodes the video no larger than the largest pane draws it', async () => {
    const made = setup(true);
    hub = made.hub;
    await hub.start();
    const open = async () => {
      const ws = new WebSocket(`${hub!.getWsUrl()}&video=h264&screens=both`);
      await new Promise((r) => ws.once('open', r));
      return ws;
    };
    const small = await open();
    made.session.foldReady = true;
    await hub.fold(UDID, 0);
    const running = () => made.videoStreams.filter((v) => !v.stopped);
    const scales = () => running().map((v) => v.scales.at(-1));
    expect(scales()).toEqual([0.5, 0.5]);  // the pane has a moment to say how large it draws
    send(small, { type: 'view_scale', scale: 0.3 });
    await tick();
    expect(scales()).toEqual([0.5, 0.5]);
    const large = await open();
    expect(scales()).toEqual([0.5, 0.5]);  // a pane just connected has a moment to say how large it draws
    send(large, { type: 'view_scale', scale: 0.7 });
    await tick();
    expect(scales()).toEqual([0.75, 0.75]);
    large.close();
    await tick();
    expect(scales()).toEqual([0.5, 0.5]);
    const older = await open();  // a pane that never says (an older one) gets the full size
    await sleep(1100);
    expect(scales()).toEqual([1, 1]);
    older.close();
    small.close();
  }, 10_000);

  it('gives a pane that draws one screen the stream of the screen in use, switching with it', async () => {
    const made = setup(true);
    hub = made.hub;
    await hub.start();
    const ws = new WebSocket(`${hub.getWsUrl()}&video=h264`);
    const configs: any[] = [];
    const packets: Buffer[] = [];
    ws.on('message', (data, binary) => {
      if (binary) packets.push(data as Buffer);
      else if (JSON.parse(String(data)).type === 'video_config') configs.push(JSON.parse(String(data)));
    });
    await new Promise((r) => ws.once('open', r));
    made.session.foldReady = true;
    await hub.fold(UDID, 0);
    const [cover, inner] = made.videoStreams.filter((v) => !v.stopped);
    cover.callbacks.onConfig({ codec: 'avc1.640034', width: 1398, height: 2034, description: 'AA==' });
    inner.callbacks.onConfig({ codec: 'avc1.640034', width: 2007, height: 2853, description: 'AA==' });
    cover.callbacks.onChunk({ key: true, timestampUs: 1, data: Buffer.from([1]) });
    inner.callbacks.onChunk({ key: true, timestampUs: 2, data: Buffer.from([2]) });
    await tick();
    expect(configs.map((c) => c.screen)).toEqual(['cover']);
    expect(packets.map((p) => p[2 + p[1]])).toEqual([1 | 2]);
    // With the inner screen in use: its format, and its frames from its next keyframe on.
    const asked = inner.keyframesAsked;
    await hub.fold(UDID, 180);
    await tick();
    expect(configs.map((c) => c.screen)).toEqual(['cover', 'inner']);
    expect(inner.keyframesAsked).toBeGreaterThan(asked);
    inner.callbacks.onChunk({ key: false, timestampUs: 3, data: Buffer.from([3]) });
    cover.callbacks.onChunk({ key: true, timestampUs: 4, data: Buffer.from([4]) });
    inner.callbacks.onChunk({ key: true, timestampUs: 5, data: Buffer.from([5]) });
    await tick();
    expect(packets.map((p) => p[2 + p[1]])).toEqual([1 | 2, 1 | 4]);
    ws.close();
  }, 20_000);

  it('names fold positions by the hinge angle', () => {
    expect([0, 2, 3, 130, 177, 178, 180].map(foldPositionAt)).toEqual(['closed', 'closed', 'half_open', 'half_open', 'half_open', 'open', 'open']);
  });

  it('does not fold a simulator that has no hinge', async () => {
    const made = setup(true);
    hub = made.hub;
    expect(await hub.fold(UDID, 180)).toBeNull();
    expect(made.helperCalls).toEqual([]);
  });

  it('turns the whole device in the pane while a foldable is open', async () => {
    const made = setup(true);
    hub = made.hub;
    await hub.start();
    const ws = await connect(hub);
    const seen: any[] = [];
    ws.on('message', (data) => {
      const m = JSON.parse(String(data));
      if (m.type === 'orientation') seen.push([m.device, m.screen]);
    });
    made.session.foldReady = true;
    made.session.deviceOrientation = null as any;
    made.session.interfaceOrientation = 4;
    made.session.interfaceOrientation = 1;  // the app's report trails the switch; the inner screen's own turn decides
    await hub.fold(UDID, 180);
    await tick();
    expect(seen.at(-1)).toEqual([4, 1]);  // held the way the system turns the inner screen
    ws.close();
  });

  it('turns on app accessibility through the helper once, without a pane', async () => {
    const made = setup(true);
    hub = made.hub;
    expect(await hub.enableAppAccessibility(UDID)).toBe(true);
    expect(await hub.enableAppAccessibility(UDID)).toBe(true);
    expect(made.helperCalls).toEqual(['accessibility on']);
    expect(await hub.enableAppAccessibility('OTHER-UDID')).toBe(false);
  });

  it('presses Home, Lock and Siri through the helper, holding Siri as on a device', async () => {
    const made = setup(true);
    hub = made.hub;
    await hub.start();
    const ws = await connect(hub);
    press(ws, 'home');
    await tick(120);
    press(ws, 'lock');
    await tick(120);
    press(ws, 'siri');
    await tick(1100);
    expect(made.helperCalls).toEqual(['button home 50', 'button lock 50', 'button siri 1000']);
    expect(made.backendCalls).toEqual([]);
    ws.close();
  });

  it('presses buttons through the driver while the helper has no button service', async () => {
    const made = setup(true, false);
    hub = made.hub;
    await hub.start();
    const ws = await connect(hub);
    press(ws, 'home');
    await tick(2300);  // the helper gets a moment to open its input session first
    expect(made.helperCalls).toEqual([]);
    expect(made.backendCalls).toEqual(['button home']);
    ws.close();
  }, 5000);

  it('types text as key presses, with Shift around capitals and symbols', async () => {
    const made = setup(true);
    hub = made.hub;
    await hub.start();
    const ws = await connect(hub);
    send(ws, { type: 'type', text: 'aB!' });
    await tick(200);
    send(ws, { type: 'key', key: 'Enter' });
    await tick(120);
    expect(made.helperCalls).toEqual([
      'key 4 down', 'key 4 up',
      'key 225 down', 'key 5 down', 'key 5 up', 'key 225 up',
      'key 225 down', 'key 30 down', 'key 30 up', 'key 225 up',
      'key 40 down', 'key 40 up',
    ]);
    expect(made.backendCalls).toEqual([]);
    ws.close();
  });

  it('inserts text the US layout cannot type as Unicode text, with Return between lines', async () => {
    const made = setup(true);
    hub = made.hub;
    await hub.start();
    const ws = await connect(hub);
    send(ws, { type: 'type', text: '你好\ncafé 🙂' });
    await tick(150);
    expect(made.helperCalls).toEqual(['text 你好', 'key 40 down', 'key 40 up', 'text café 🙂']);
    expect(made.backendCalls).toEqual([]);
    ws.close();
  });

  it('lifts a direct finger when the pane disconnects, and stops the helper once no pane has come back for a while', async () => {
    const made = setup(true, true, 1, true, { paneLingerMs: 150 });
    hub = made.hub;
    await hub.start();
    const ws = await connect(hub);
    touch(ws, 'down', 44, 95.6);
    await tick();
    ws.close();
    await tick(80);
    expect(made.helperCalls).toEqual(['down 0.100,0.100', 'up 0.100,0.100']);  // the finger lifts at once
    await tick(150);
    expect(made.helperCalls).toEqual(['down 0.100,0.100', 'up 0.100,0.100', 'stop']);
  });

  it('stops its input helper when another copy of the plugin claims the simulator, and claims it back for input', async () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'claims-'));
    const claims = new SimulatorClaims(folder, process.pid);
    const other = new SimulatorClaims(folder, process.ppid);  // another running process stands for another copy
    const made = setup(true, true, 1, true, { claims });
    hub = made.hub;
    await hub.start();
    const ws = await connect(hub);
    const notices: string[] = [];
    ws.on('message', (data) => {
      const msg = JSON.parse(String(data));
      if (msg.type === 'notice') notices.push(msg.message);
    });
    await tick();
    expect(made.inputStarts()).toBe(1);
    expect(claims.holder(UDID)).toBe(process.pid);
    other.claim(UDID);
    await tick(300);
    expect(made.helperCalls).toContain('stop');
    expect(notices[0]).toMatch(/Another window is driving this simulator/);
    touch(ws, 'down', 44, 95.6);  // input here takes it back
    await tick(100);
    expect(made.inputStarts()).toBe(2);
    expect(claims.holder(UDID)).toBe(process.pid);
    ws.close();
    claims.close();
    fs.rmSync(folder, { recursive: true, force: true });
  });

  it('keeps the video paused for a pane that comes back soon, and resumes it instead of starting it again', async () => {
    const made = setup(true, true, 1, true, { paneLingerMs: 300 });
    hub = made.hub;
    await hub.start();
    const first = new WebSocket(`${hub.getWsUrl()}&video=h264`);
    await new Promise((r) => first.once('open', r));
    await tick();
    const started = made.videoStreams.length;
    expect(started).toBeGreaterThan(0);
    const running = made.videoStreams.filter((v) => !v.stopped);
    first.close();
    await tick(80);
    expect(running.every((v) => !v.stopped)).toBe(true);
    const second = new WebSocket(`${hub.getWsUrl()}&video=h264`);
    await new Promise((r) => second.once('open', r));
    await tick();
    expect(made.videoStreams.length).toBe(started);  // nothing started again
    expect(running.every((v) => !v.stopped)).toBe(true);
    expect(made.pausedCalls()).toEqual(running.flatMap(() => [true]).concat(running.map(() => false)));
    second.close();
    await tick(400);
    expect(running.every((v) => v.stopped)).toBe(true);  // nobody came back this time
  });
});
