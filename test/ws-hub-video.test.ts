import { afterEach, describe, expect, it } from 'vitest';
import http from 'node:http';
import WebSocket from 'ws';
import { SimulatorWsHub } from '../src/server/ws-hub.js';
import type { VideoStreamCallbacks } from '../src/driver/backend.js';

const UDID = '9245B25D-76EC-4EA1-8E72-3CC65B2F6BDD';

/** `foldScreen`: the simulator folds, with that screen lit. */
function fakeManager(foldScreen: 'cover' | 'inner' | null = null) {
  const video: { callbacks: VideoStreamCallbacks | null; keyframeRequests: number; stopped: number; starts: number } = {
    callbacks: null,
    keyframeRequests: 0,
    stopped: 0,
    starts: 0,
  };
  const images = { starts: 0, stopped: 0 };
  const manager = {
    getActiveUdid: () => UDID,
    getActiveDevice: () => ({ udid: UDID, state: 'Booted' }),
    getDevicesCache: () => [],
    getCapabilities: () => ({ kind: 'axe', label: 'test' }),
    getBackend: () => ({ capabilities: { kind: 'axe', label: 'test', interactiveInput: true } }),
    coordinator: { recordHumanStep() {} },
    ensureLogStream() {},
    stopLogStream() {},
    startVideoStream(callbacks: VideoStreamCallbacks) {
      video.starts++;
      video.callbacks = callbacks;
      return { stop: () => void video.stopped++, requestKeyframe: () => void video.keyframeRequests++ };
    },
    startFrameStream() {
      images.starts++;
      return { stop: () => void images.stopped++ };
    },
    startSimInput: () => null,
    foldState: () => (foldScreen ? { position: 'open', hinge: 180, screen: foldScreen } : null),
    foldScreen: () => foldScreen ?? 'cover',
  };
  return { manager, video, images };
}

interface Received { text: any[]; binary: Buffer[] }

async function connect(hub: SimulatorWsHub, h264: boolean, extra = ''): Promise<{ ws: WebSocket; got: Received }> {
  const ws = new WebSocket(`${hub.getWsUrl()}${h264 ? '&video=h264' : ''}${extra}`);
  const got: Received = { text: [], binary: [] };
  ws.on('message', (data, isBinary) => {
    if (isBinary) got.binary.push(data as Buffer);
    else got.text.push(JSON.parse(String(data)));
  });
  await new Promise((resolve) => ws.once('open', resolve));
  await new Promise((r) => setTimeout(r, 20));
  return { ws, got };
}

const tick = () => new Promise((r) => setTimeout(r, 30));
const chunk = (key: boolean, n: number) => ({ key, timestampUs: n, data: Buffer.from([0, 0, 0, 1, n]) });
const config = { codec: 'avc1.640033', width: 1320, height: 2868, description: 'AA==' };

describe('SimulatorWsHub H.264 video', () => {
  let hub: SimulatorWsHub | null = null;
  const sockets: WebSocket[] = [];
  afterEach(() => {
    for (const s of sockets.splice(0)) s.close();
    hub?.close();
    hub = null;
  });

  it("names the screen a foldable's stream captures, so panes draw it only there", async () => {
    const { manager, video } = fakeManager('inner');
    hub = new SimulatorWsHub(manager as any);
    await hub.start();
    const a = await connect(hub, true);
    sockets.push(a.ws);
    video.callbacks!.onConfig(config);
    await tick();
    expect(a.got.text.find((m) => m.type === 'video_config')).toMatchObject({ ...config, udid: UDID, screen: 'inner' });
  });

  it('streams config then frames from the first keyframe, and resyncs late joiners on a keyframe', async () => {
    const { manager, video, images } = fakeManager();
    hub = new SimulatorWsHub(manager as any);
    await hub.start();
    const a = await connect(hub, true);
    sockets.push(a.ws);
    expect(video.starts).toBe(1);
    expect(images.starts).toBe(0);

    video.callbacks!.onChunk(chunk(false, 1)); // before any keyframe: withheld
    video.callbacks!.onConfig(config);
    video.callbacks!.onChunk(chunk(true, 2));
    video.callbacks!.onChunk(chunk(false, 3));
    await tick();
    expect(a.got.text.find((m) => m.type === 'video_config')).toMatchObject({ ...config, udid: UDID });
    expect(a.got.binary.map((b) => b[0])).toEqual([4, 4]);
    expect(a.got.binary.map((b) => b[b.length - 1])).toEqual([2, 3]);

    const before = video.keyframeRequests;
    const b = await connect(hub, true);
    sockets.push(b.ws);
    expect(b.got.text.find((m) => m.type === 'video_config')).toMatchObject(config);
    expect(video.keyframeRequests).toBe(before + 1);
    video.callbacks!.onChunk(chunk(false, 4)); // B waits for a keyframe, A keeps receiving
    video.callbacks!.onChunk(chunk(true, 5));
    await tick();
    expect(b.got.binary.map((x) => x[x.length - 1])).toEqual([5]);
    expect(a.got.binary.map((x) => x[x.length - 1])).toEqual([2, 3, 4, 5]);
  });

  it('switches everyone to image frames when a viewer without H.264 joins, and back when it leaves', async () => {
    const { manager, video, images } = fakeManager();
    hub = new SimulatorWsHub(manager as any);
    await hub.start();
    const a = await connect(hub, true);
    sockets.push(a.ws);
    const legacy = await connect(hub, false);
    expect(video.stopped).toBe(1);
    expect(images.starts).toBe(1);
    legacy.ws.close();
    await tick();
    expect(images.stopped).toBe(1);
    expect(video.starts).toBe(2);
  });

  it('falls back to image frames when the helper fails', async () => {
    const { manager, video, images } = fakeManager();
    hub = new SimulatorWsHub(manager as any);
    await hub.start();
    const a = await connect(hub, true);
    sockets.push(a.ws);
    video.callbacks!.onError(new Error('sim-stream stopped (code=1)'));
    await tick();
    expect(images.starts).toBe(1);
    expect(a.got.text.find((m) => m.type === 'stream_error')?.message).toMatch(/switching to image frames/);
  });

  it('notices when the active simulator is shut down elsewhere and tells the panes', async () => {
    const { manager, video } = fakeManager();
    let state = 'Booted';
    (manager as any).getActiveDevice = () => ({ udid: UDID, state });
    (manager as any).refreshDevices = async () => [];
    hub = new SimulatorWsHub(manager as any);
    hub.setStateSource(() => ({ activeDevice: { udid: UDID, state } }) as any);
    await hub.start();
    const a = await connect(hub, true);  // a pane that asks for the state when told it changed
    sockets.push(a.ws);
    expect(video.starts).toBe(1);
    state = 'Shutdown';
    await (hub as any).checkActiveDevice();
    await tick();
    expect(video.stopped).toBe(1);
    expect(a.got.text.some((m) => m.type === 'state_changed')).toBe(true);
    state = 'Booted';
    await (hub as any).checkActiveDevice();
    expect(video.starts).toBe(2);
  });

  it('pushes the state to panes that take it when it changes, each newer than the last', async () => {
    const { manager } = fakeManager();
    let state = { activeUdid: UDID, activeDevice: { udid: UDID, state: 'Booted', fold: { position: 'open', hinge: 180, screen: 'inner' } } };
    hub = new SimulatorWsHub(manager as any);
    hub.setStateSource(() => state as any);
    await hub.start();
    const a = await connect(hub, false, '&state=push');
    sockets.push(a.ws);
    const pushed = () => a.got.text.filter((m) => m.type === 'state');
    expect(pushed()).toHaveLength(1);  // the state as it is, on connecting
    const first = pushed()[0].state.stateVersion;
    expect(first).toBeGreaterThan(0);

    hub.publishState();  // nothing changed: nothing pushed
    await tick();
    expect(pushed()).toHaveLength(1);

    // The hinge alone reaches panes in hinge messages; it is not a new state.
    state = { ...state, activeDevice: { ...state.activeDevice, fold: { ...state.activeDevice.fold, hinge: 170 } } };
    hub.publishState();
    await tick();
    expect(pushed()).toHaveLength(1);

    state = { ...state, activeDevice: { ...state.activeDevice, fold: { position: 'half_open', hinge: 120, screen: 'inner' } } };
    hub.publishState();
    hub.publishState();  // many calls in one turn make one push
    await tick();
    expect(pushed()).toHaveLength(2);
    expect(pushed()[1].state.activeDevice.fold).toEqual({ position: 'half_open', hinge: 120, screen: 'inner' });
    expect(pushed()[1].state.stateVersion).toBeGreaterThan(first);
    expect(a.got.text.some((m) => m.type === 'state_changed')).toBe(false);
    expect(hub.currentState()?.stateVersion).toBe(pushed()[1].state.stateVersion);
  });

  it('honors a keyframe request from a viewer whose decoder lost sync', async () => {
    const { manager, video } = fakeManager();
    hub = new SimulatorWsHub(manager as any);
    await hub.start();
    const a = await connect(hub, true);
    sockets.push(a.ws);
    video.callbacks!.onConfig(config);
    video.callbacks!.onChunk(chunk(true, 1));
    await tick();
    const before = video.keyframeRequests;
    a.ws.send(JSON.stringify({ type: 'request_keyframe' }));
    await tick();
    expect(video.keyframeRequests).toBe(before + 1);
    video.callbacks!.onChunk(chunk(false, 2)); // withheld until the requested keyframe
    video.callbacks!.onChunk(chunk(true, 3));
    await tick();
    expect(a.got.binary.map((x) => x[x.length - 1])).toEqual([1, 3]);
  });
});

describe('SimulatorWsHub port', () => {
  it('listens on the port it had before a restart when that is free, else on another', async () => {
    const probe = http.createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const port = (probe.address() as { port: number }).port;
    await new Promise((resolve) => probe.close(resolve));
    const first = new SimulatorWsHub(fakeManager() as any);
    expect(await first.start(port)).toBe(port);
    const second = new SimulatorWsHub(fakeManager() as any);  // the port is taken now
    const other = await second.start(port);
    expect(other).not.toBe(port);
    expect(other).toBeGreaterThan(0);
    first.close();
    second.close();
  });
});
