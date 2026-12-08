import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AxNode, EnvStatus } from '../src/shared/types.js';

const readyEnv: EnvStatus = {
  state: 'ready',
  platform: 'darwin',
  xcodeInstalled: true,
  xcodePath: '/Applications/Xcode.app',
  developerDir: '/Applications/Xcode.app/Contents/Developer',
  iosRuntimesCount: 1,
  iosRuntimes: ['iOS 27.2'],
  axeInstalled: false,
  axePath: null,
  message: '',
  commands: {},
};
const env = vi.hoisted(() => ({ current: null as EnvStatus | null }));
vi.mock('../src/driver/env-check.js', () => ({ probeEnvironment: () => env.current, probeEnvironmentAsync: async () => env.current }));

const { isUnloadedApp, parseDeviceTypes, SimAxError, startSimAx, toAxNode } = await import('../src/driver/sim-ax.js');
const { BackendManager } = await import('../src/driver/manager.js');
const { SimctlBackend } = await import('../src/driver/simctl-backend.js');
type SimAxSession = import('../src/driver/sim-ax.js').SimAxSession;
type SimAxTree = import('../src/driver/sim-ax.js').SimAxTree;
const { parseScreens } = await import('../src/driver/devicectl.js');
type SimScreen = import('../src/driver/devicectl.js').SimScreen;

/** The iPhone Duo's screens as devicectl reads them, with the given one lit and in use (none: neither). */
function duoScreens(used: 'cover' | 'inner' | null): SimScreen[] {
  const json = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'devicectl-displays-duo.json'), 'utf8'));
  return parseScreens(json).map((screen) => {
    const on = used === (screen.primary ? 'cover' : 'inner');
    return { ...screen, lit: on, active: on };
  });
}

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-sim-ax.mjs');
const UDID = '9245B25D-76EC-4EA1-8E72-3CC65B2F6BDD';

const node = (type: string, frame: AxNode['frame'], children: AxNode[] = [], label?: string): AxNode => ({ type, label, frame, children });
const unloaded = node('Application', { x: 0, y: 0, width: 0, height: 0 });
const loaded = node('Application', { x: 0, y: 0, width: 956, height: 440 }, [node('Button', { x: 1, y: 2, width: 3, height: 4 }, [], 'OK')], 'App');

describe('sim-ax replies', () => {
  it('gives nodes the server shape and leaves out empty text', () => {
    expect(toAxNode({ type: 'Button', label: '', value: 'On', frame: { x: '1', y: null }, children: [{}] })).toEqual({
      type: 'Button',
      label: undefined,
      identifier: undefined,
      value: 'On',
      enabled: true,
      frame: { x: 1, y: 0, width: 0, height: 0 },
      children: [{ type: 'Other', label: undefined, identifier: undefined, value: undefined, enabled: true, frame: { x: 0, y: 0, width: 0, height: 0 }, children: [] }],
    });
  });

  it('recognizes an app that has not loaded its accessibility support', () => {
    expect(isUnloadedApp(unloaded)).toBe(true);
    expect(isUnloadedApp(loaded)).toBe(false);
    expect(isUnloadedApp(node('Application', { x: 0, y: 0, width: 440, height: 956 }))).toBe(false);  // an empty screen
  });
});

describe('simulator model screens', () => {
  it('reads each model in portrait points with its family, skipping incomplete entries', () => {
    const types = parseDeviceTypes(
      JSON.stringify({
        deviceTypes: [
          { identifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-Duo', name: 'iPhone Duo', family: 'iPhone', width: 466, height: 678, scale: 3 },
          { identifier: 'com.apple.CoreSimulator.SimDeviceType.iPad-Pro-13-inch-M5-12GB', family: 'iPad', width: 1376, height: 1032, scale: 2 },
          { identifier: 'com.apple.CoreSimulator.SimDeviceType.Apple-TV-4K', family: 'Apple TV', width: 1920, height: 1080, scale: 1 },
          { identifier: 'broken', width: 0, height: 10, scale: 2 },
        ],
      }),
    );
    expect([...types.keys()]).toHaveLength(3);
    expect(types.get('com.apple.CoreSimulator.SimDeviceType.iPhone-Duo')).toEqual({ screenPoints: { width: 466, height: 678, scale: 3 }, family: 'iphone' });
    expect(types.get('com.apple.CoreSimulator.SimDeviceType.iPad-Pro-13-inch-M5-12GB')).toEqual({ screenPoints: { width: 1032, height: 1376, scale: 2 }, family: 'ipad' });
    expect(types.get('com.apple.CoreSimulator.SimDeviceType.Apple-TV-4K')?.family).toBeNull();
  });

  it("keeps where Xcode's frame artwork and screen shape are for each model", () => {
    const types = parseDeviceTypes(
      JSON.stringify({
        deviceTypes: [
          {
            identifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-Duo', family: 'iPhone', width: 466, height: 678, scale: 3,
            chromePath: '/Library/Developer/DeviceKit/Chrome/phone15.devicechrome/Contents/Resources',
            screenMaskPath: '/Library/Developer/DeviceKit/FramebufferMasks/mask.pdf',
          },
          { identifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-SE', family: 'iPhone', width: 375, height: 667, scale: 2 },
        ],
      }),
    );
    expect(types.get('com.apple.CoreSimulator.SimDeviceType.iPhone-Duo')).toMatchObject({
      chromePath: '/Library/Developer/DeviceKit/Chrome/phone15.devicechrome/Contents/Resources',
      screenMaskPath: '/Library/Developer/DeviceKit/FramebufferMasks/mask.pdf',
    });
    expect(types.get('com.apple.CoreSimulator.SimDeviceType.iPhone-SE')?.chromePath).toBeUndefined();
  });
});

describe('startSimAx', () => {
  let session: SimAxSession | null = null;
  beforeAll(() => fs.chmodSync(FAKE, 0o755));
  afterEach(() => {
    session?.stop();
    session = null;
    delete process.env.FAKE_SIM_AX_MODE;
  });

  it('answers each request with its own tree', async () => {
    session = startSimAx(FAKE, UDID, null);
    const [first, second] = await Promise.all([session.readTree(), session.readTree()]);
    expect(first.process).toBe('FakeApp');
    expect(first.root.label).toBe(UDID);
    expect(first.root.children?.[0]).toMatchObject({ type: 'Button', label: 'read 1', identifier: 'b', enabled: false, frame: { x: 10, y: 20, width: 30, height: 40 } });
    expect(second.root.children?.[0].label).toBe('read 2');
  });

  it('returns screenshots with the turn it asked for', async () => {
    session = startSimAx(FAKE, UDID, null);
    const shot = await session.screenshot(-90);
    expect(shot).toMatchObject({ mimeType: 'image/jpeg', width: 3, height: 2 });
    expect(shot.data.toString()).toBe('jpeg turned -90');
  });

  it('rejects with the helper error', async () => {
    process.env.FAKE_SIM_AX_MODE = 'error';
    session = startSimAx(FAKE, UDID, null);
    const failure = await session.readTree().catch((err) => err);
    expect(failure).toBeInstanceOf(SimAxError);
    expect(failure).toMatchObject({ message: 'No app is in front', retry: true });
    expect(session.ended).toBe(false);
  });

  it('reports why the helper could not start', async () => {
    process.env.FAKE_SIM_AX_MODE = 'fail-start';
    const exited = new Promise<string>((resolve) => {
      session = startSimAx(FAKE, UDID, null, { onExit: resolve });
    });
    await expect(session!.readTree()).rejects.toThrow('Simulator not found');
    expect(await exited).toContain('Simulator not found');
    expect(session!.ended).toBe(true);
  });

  it('stops a helper that does not answer in time', async () => {
    process.env.FAKE_SIM_AX_MODE = 'silent';
    session = startSimAx(FAKE, UDID, null);
    await expect(session.readTree(200)).rejects.toThrow('did not answer within 200 ms');
    expect(session.ended).toBe(true);
    await expect(session.readTree()).rejects.toThrow('not running');
  });
});

/**
 * A manager whose native tree reader returns the given trees (or errors) in turn, repeating the last one. A bare
 * tree is read from an app; SimAxTree replies name the process.
 */
class TestManager extends BackendManager {
  reads = 0;
  shots: number[] = [];
  /** What devicectl would read: a foldable's screens, or null. */
  screens: SimScreen[] | null = null;
  constructor(private readonly replies: Array<AxNode | SimAxTree | Error>) {
    super(false);
    this.setNativeHelpers({ simStream: null, simInput: '/bin/sim-input', simAx: '/bin/sim-ax' });
  }
  protected override readScreens(): Promise<SimScreen[] | null> {
    return Promise.resolve(this.screens);
  }
  protected override startTreeReader(udid: string): SimAxSession {
    return {
      udid,
      ended: false,
      readTree: async () => {
        const reply = this.replies[Math.min(this.reads++, this.replies.length - 1)];
        if (reply instanceof Error) throw reply;
        return 'root' in reply ? reply : { root: reply, process: 'App' };
      },
      screenshot: async (turn: number) => {
        this.shots.push(turn);
        return { seq: 0, mimeType: 'image/jpeg' as const, width: 1, height: 1, data: Buffer.from('jpeg') };
      },
      stop() {},
    };
  }
}

describe('BackendManager element tree', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    env.current = null;
  });

  it('reads through the native helper after turning on app accessibility', async () => {
    env.current = readyEnv;
    const manager = new TestManager([loaded]);
    const waker = vi.fn(async () => true);
    manager.setAppAccessibilityWaker(waker);
    expect(await manager.describeUi(UDID)).toBe(loaded);
    expect(waker).toHaveBeenCalledWith(UDID);
  });

  it('waits for an app that is still loading its accessibility support', async () => {
    env.current = readyEnv;
    const manager = new TestManager([unloaded, unloaded, loaded]);
    manager.setAppAccessibilityWaker(async () => true);
    expect(await manager.describeUi(UDID)).toBe(loaded);
    expect(manager.reads).toBe(3);
  });

  it('keeps trying while no app is in front yet, as right after a boot', async () => {
    env.current = readyEnv;
    const manager = new TestManager([new SimAxError('No app is in front', true), loaded]);
    expect(await manager.describeUi(UDID)).toBe(loaded);
    expect(manager.reads).toBe(2);
  });

  it('does not retry a failure that will not pass', async () => {
    env.current = readyEnv;
    const manager = new TestManager([new SimAxError('Simulator not found', false), loaded]);
    await expect(manager.describeUi(UDID)).rejects.toThrow('Simulator not found');
    expect(manager.reads).toBe(1);
  });

  it('explains an app without elements when nothing else can read the tree', async () => {
    env.current = readyEnv;
    const manager = new TestManager([unloaded]);
    await expect(manager.describeUi(UDID)).rejects.toThrow('has not made its accessibility elements available');
    expect(manager.reads).toBe(1);  // the setting could not be turned on, so there is nothing to wait for
  });

  it('falls back to AXe when the helper fails or the app has no elements', async () => {
    env.current = { ...readyEnv, axeInstalled: true, axePath: '/nonexistent/axe' };
    const fromAxe = node('Application', { x: 0, y: 0, width: 440, height: 956 }, [], 'from AXe');
    for (const reply of [new Error('sim-ax stopped'), unloaded]) {
      const manager = new TestManager([reply]);
      const axe = vi.spyOn(manager.getBackend(), 'describeUi').mockResolvedValue(fromAxe);
      expect(await manager.describeUi(UDID)).toBe(fromAxe);
      expect(axe).toHaveBeenCalledWith(UDID);
      manager.dispose();
    }
  });

  it('takes screenshots from the screen buffer, turned upright for the app, or through simctl', async () => {
    env.current = readyEnv;
    const manager = new TestManager([loaded]);
    const simctl = vi.spyOn(manager.getBackend(), 'screenshot').mockResolvedValue({ seq: 1, mimeType: 'image/png', width: 1, height: 1, data: Buffer.from('png') });
    expect((await manager.captureScreen(UDID, 3)).mimeType).toBe('image/jpeg');
    expect((await manager.captureScreen(UDID, 4)).mimeType).toBe('image/jpeg');
    expect(manager.shots).toEqual([-90, 90]);
    expect((await manager.captureScreen(UDID, null)).mimeType).toBe('image/png');  // orientation unknown
    expect(simctl).toHaveBeenCalledTimes(1);
  });

  it('reports native input and inspection once both helpers are built', () => {
    env.current = readyEnv;
    const manager = new TestManager([loaded]);
    expect(manager.getCapabilities()).toMatchObject({ kind: 'native', label: 'Interactive', interactiveInput: true, accessibilityTree: true, rotation: true });
    manager.setNativeHelpers({ simStream: null, simInput: null, simAx: null });
    expect(manager.getCapabilities()).toEqual(manager.getBackend().capabilities);
  });

  it("uses CoreSimulator's screen for each model instead of the name table", async () => {
    env.current = readyEnv;
    vi.spyOn(SimctlBackend.prototype, 'listDevices').mockResolvedValue([
      {
        udid: UDID,
        name: 'My iPad',
        deviceTypeIdentifier: 'com.apple.CoreSimulator.SimDeviceType.iPad-Next',
        runtime: 'iOS 27.2',
        state: 'Shutdown',
        screenPoints: { width: 820, height: 1180, scale: 2 },
        orientation: 'portrait',
      },
    ]);
    const manager = new TestManager([loaded]);
    manager.setDeviceTypes(new Map([['com.apple.CoreSimulator.SimDeviceType.iPad-Next', { screenPoints: { width: 1032, height: 1376, scale: 2 }, family: 'ipad' as const }]]));
    const [device] = await manager.refreshDevices();
    expect(device.screenPoints).toEqual({ width: 1032, height: 1376, scale: 2 });
    expect(device.family).toBe('ipad');
  });

  it('starts on the simulator last chosen in a pane while it runs, else on one that runs', async () => {
    env.current = readyEnv;
    const phone = (udid: string, state: string) => ({
      udid,
      name: udid,
      deviceTypeIdentifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-Next',
      runtime: 'iOS 27.2',
      state,
      screenPoints: { width: 402, height: 874, scale: 3 },
      orientation: 'portrait' as const,
    });
    const list = vi.spyOn(SimctlBackend.prototype, 'listDevices');
    const activeAfterStart = async (devices: ReturnType<typeof phone>[], chosen?: string) => {
      list.mockResolvedValue(devices.map((d) => ({ ...d })));
      const manager = new TestManager([loaded]);
      manager.setPreferredUdid(chosen);
      await manager.refreshDevices();
      return manager.getActiveUdid();
    };
    expect(await activeAfterStart([phone('A', 'Booted'), phone('B', 'Booted')], 'B')).toBe('B');
    expect(await activeAfterStart([phone('A', 'Booted'), phone('B', 'Shutdown')], 'B')).toBe('A');
    expect(await activeAfterStart([phone('A', 'Shutdown'), phone('B', 'Shutdown')], 'B')).toBe('B');
    expect(await activeAfterStart([phone('A', 'Booted'), phone('B', 'Booted')], 'gone')).toBe('A');
    expect(await activeAfterStart([phone('A', 'Shutdown'), phone('B', 'Booted')])).toBe('B');
  });

  it('reports a simulator as Booting while it boots, and as listed by simctl afterwards', async () => {
    env.current = readyEnv;
    const device = {
      udid: UDID,
      name: 'iPhone Next',
      deviceTypeIdentifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-Next',
      runtime: 'iOS 27.2',
      state: 'Shutdown',
      screenPoints: { width: 402, height: 874, scale: 3 },
      orientation: 'portrait' as const,
    };
    const list = vi.spyOn(SimctlBackend.prototype, 'listDevices').mockResolvedValue([{ ...device }]);
    let finishBoot: () => void = () => {};
    vi.spyOn(SimctlBackend.prototype, 'boot').mockImplementation(
      () => new Promise((resolve) => (finishBoot = () => resolve({ ...device, state: 'Booted' }))),
    );
    const manager = new TestManager([loaded]);
    await manager.refreshDevices();
    const booting = manager.bootDevice(UDID);
    expect(manager.getDevicesCache()[0].state).toBe('Booting');
    expect((await manager.refreshDevices())[0].state).toBe('Booting');  // simctl still says Shutdown
    list.mockResolvedValue([{ ...device, state: 'Booted' }]);
    finishBoot();
    await booting;
    expect(manager.getDevicesCache()[0].state).toBe('Booted');
  });

  it("uses a foldable's inner screen while it is open, and its cover screen when closed", async () => {
    env.current = readyEnv;
    const duo = 'com.apple.CoreSimulator.SimDeviceType.iPhone-Duo';
    vi.spyOn(SimctlBackend.prototype, 'listDevices').mockResolvedValue([
      { udid: UDID, name: 'iPhone Duo', deviceTypeIdentifier: duo, runtime: 'iOS 27.2', state: 'Booted', screenPoints: { width: 393, height: 852, scale: 3 }, orientation: 'portrait' },
    ]);
    const manager = new TestManager([loaded]);
    manager.setDeviceTypes(new Map([[duo, { screenPoints: { width: 466, height: 678, scale: 3 }, family: 'iphone' as const }]]));
    await manager.refreshDevices();
    manager.screens = duoScreens('inner');
    expect(await manager.refreshFoldScreens(UDID)).toBe(true);
    expect(manager.getActiveDevice()).toMatchObject({ fold: { position: 'open', screen: 'inner' }, screenPoints: { width: 669, height: 951, scale: 3 } });
    expect(manager.foldScreen(UDID)).toBe('inner');
    const readFrom = Date.now();
    expect(manager.foldSettledAt(UDID)).toBeLessThanOrEqual(readFrom);  // only the screen in use is lit
    expect(manager.innerScreenTurn(UDID)).toBe(4);  // the system shows the inner screen turned a quarter
    const [listed] = await manager.refreshDevices();  // kept across a device list refresh
    expect(listed).toMatchObject({ fold: { screen: 'inner' }, screenPoints: { width: 669, height: 951 } });
    expect(manager.setFoldHinge(UDID, 130)).toBe(true);
    expect(manager.getActiveDevice()?.fold).toEqual({ position: 'half_open', hinge: 130, screen: 'inner' });
    expect(manager.setFoldHinge(UDID, 130.4)).toBe(false);
    // While the hinge moves both screens are lit: the one the system shows its interface on (marked active) is in use.
    manager.screens = duoScreens('inner').map((screen) => ({ ...screen, lit: true }));
    manager.setFoldHinge(UDID, 60);
    expect(await manager.refreshFoldScreens(UDID)).toBe(false);
    expect(manager.foldScreen(UDID)).toBe('inner');
    expect(manager.foldSettledAt(UDID)).toBeNull();  // SpringBoard has not decided yet
    // With one screen lit, that one is in use, whatever the active mark says (it can lag, as after a wake).
    manager.screens = duoScreens('inner').map((screen) => ({ ...screen, active: screen.primary }));
    expect(await manager.refreshFoldScreens(UDID)).toBe(false);
    expect(manager.foldScreen(UDID)).toBe('inner');
    // Where devicectl does not say (older Xcode versions), both lit or neither, the hinge decides: the inner screen
    // from 90 degrees.
    manager.screens = duoScreens('inner').map((screen) => ({ ...screen, lit: true, active: false }));
    expect(await manager.refreshFoldScreens(UDID)).toBe(true);
    expect(manager.foldScreen(UDID)).toBe('cover');
    manager.setFoldHinge(UDID, 130);
    expect(await manager.refreshFoldScreens(UDID)).toBe(true);
    manager.screens = duoScreens(null);
    expect(await manager.refreshFoldScreens(UDID)).toBe(false);
    manager.setFoldHinge(UDID, 85);
    expect(await manager.refreshFoldScreens(UDID)).toBe(true);
    expect(manager.foldScreen(UDID)).toBe('cover');
    manager.setFoldHinge(UDID, 0);
    manager.screens = duoScreens('cover');
    expect(await manager.refreshFoldScreens(UDID)).toBe(false);
    expect(manager.getActiveDevice()).toMatchObject({ fold: { position: 'closed', screen: 'cover' }, screenPoints: { width: 466, height: 678, scale: 3 } });
  });

  it("puts an open foldable's element frames in the upright screen, from the home screen and from apps", async () => {
    env.current = readyEnv;
    const duo = 'com.apple.CoreSimulator.SimDeviceType.iPhone-Duo';
    vi.spyOn(SimctlBackend.prototype, 'listDevices').mockResolvedValue([
      { udid: UDID, name: 'iPhone Duo', deviceTypeIdentifier: duo, runtime: 'iOS 27.2', state: 'Booted', screenPoints: { width: 466, height: 678, scale: 3 }, orientation: 'portrait' },
    ]);
    // As read on the open inner screen. The home screen: root in the cover screen's size, elements in panel coordinates.
    const icon = node('Button', { x: 346, y: 153, width: 87, height: 68 }, [], 'Settings');
    const homeScreen = { root: node('Application', { x: 0, y: 0, width: 466, height: 678 }, [icon]), process: 'SpringBoard' };
    // An app: root in the inner panel's portrait size, elements already upright.
    const row = node('Button', { x: 340, y: 304, width: 527, height: 52 }, [], 'About');
    const app = node('Application', { x: 0, y: 0, width: 669, height: 951 }, [row], 'Settings');
    const manager = new TestManager([homeScreen, app, homeScreen]);
    await manager.refreshDevices();
    manager.screens = duoScreens('inner');
    await manager.refreshFoldScreens(UDID);
    manager.setLiveOrientation(UDID, 4);
    const home = await manager.describeUi(UDID);
    expect(home.frame).toEqual({ x: 0, y: 0, width: 951, height: 669 });
    expect(home.children?.[0].frame).toEqual({ x: 730, y: 346, width: 68, height: 87 });
    const settings = await manager.describeUi(UDID);
    expect(settings.frame).toEqual({ x: 0, y: 0, width: 951, height: 669 });
    expect(settings.children?.[0].frame).toEqual(row.frame);
    manager.screens = duoScreens('cover');
    await manager.refreshFoldScreens(UDID);
    manager.setLiveOrientation(UDID, 1);
    expect(await manager.describeUi(UDID)).toBe(homeScreen.root);
  });

  it("turns SpringBoard's elements upright on an iPad in landscape, and leaves an app's as they are", async () => {
    env.current = readyEnv;
    vi.spyOn(SimctlBackend.prototype, 'listDevices').mockResolvedValue([
      { udid: UDID, name: 'iPad mini', runtime: 'iOS 27.2', state: 'Booted', screenPoints: { width: 756, height: 1158, scale: 2 }, orientation: 'portrait' },
    ]);
    // As read on an iPad mini turned with the top of the device on the left: the dock sits at the panel's left edge.
    const icon = node('Button', { x: 173, y: 193, width: 96, height: 72 }, [], 'Settings');
    const homeScreen = { root: node('Application', { x: 0, y: 0, width: 1158, height: 756 }, [icon]), process: 'SpringBoard' };
    const row = node('Button', { x: 16, y: 313, width: 288, height: 52 }, [], 'General');
    const app = { root: node('Application', { x: 0, y: 0, width: 1158, height: 756 }, [row], 'Settings'), process: 'Preferences' };
    const manager = new TestManager([homeScreen, app]);
    await manager.refreshDevices();
    manager.setLiveOrientation(UDID, 3);
    expect((await manager.describeUi(UDID)).children?.[0].frame).toEqual({ x: 193, y: 487, width: 72, height: 96 });
    expect(await manager.describeUi(UDID)).toBe(app.root);
  });

  it('waits after a fold until the home screen no longer lists the screen it left', async () => {
    env.current = readyEnv;
    vi.spyOn(SimctlBackend.prototype, 'listDevices').mockResolvedValue([
      { udid: UDID, name: 'iPhone Duo', runtime: 'iOS 27.2', state: 'Booted', screenPoints: { width: 466, height: 678, scale: 3 }, orientation: 'portrait' },
    ]);
    const cover = node('Button', { x: 287, y: 348, width: 68, height: 87 }, [], 'Settings');
    const left = node('Button', { x: 248, y: 720, width: 185, height: 162 }, [], 'Reminders');  // below the cover screen
    const both = { root: node('Application', { x: 0, y: 0, width: 466, height: 678 }, [left, cover]), process: 'SpringBoard' };
    const settled = { root: node('Application', { x: 0, y: 0, width: 466, height: 678 }, [cover]), process: 'SpringBoard' };
    const manager = new TestManager([both, both, settled]);
    await manager.refreshDevices();
    await manager.waitForSettledTree(UDID);
    expect(manager.reads).toBe(3);

    const app = new TestManager([node('Application', { x: 0, y: 0, width: 466, height: 678 }, [left], 'Maps')]);
    await app.refreshDevices();
    await app.waitForSettledTree(UDID);  // an app's elements may lie off screen; its tree is not waited on
    expect(app.reads).toBe(1);
  });

  it('measures the screen from the tree root when asked to re-measure', async () => {
    env.current = readyEnv;
    vi.spyOn(SimctlBackend.prototype, 'listDevices').mockResolvedValue([
      {
        udid: UDID,
        name: 'iPhone Next',
        deviceTypeIdentifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-Next',
        runtime: 'iOS 27.2',
        state: 'Booted',
        screenPoints: { width: 393, height: 852, scale: 3 },
        orientation: 'landscape',
      },
    ]);
    const manager = new TestManager([loaded]);
    await manager.refreshDevices();
    await manager.remeasureActiveScreen();
    expect(manager.getActiveDevice()?.screenPoints).toEqual({ width: 440, height: 956, scale: 3 });
    const [listedAgain] = await manager.refreshDevices();
    expect(listedAgain.screenPoints).toEqual({ width: 440, height: 956, scale: 3 });
  });
});
