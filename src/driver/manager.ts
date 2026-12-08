import { clockwiseDegrees, fromPanelRect, isLandscape, toPortraitOrLandscape, type UIKitOrientation } from '../shared/orientation.js';
import { foldPositionAt, type AxNode, type BackendCapabilities, type DeviceFrame, type DeviceInfo, type EnvStatus, type FoldScreen, type FoldState, type FramePayload, type LogEntry } from '../shared/types.js';
import type {
  FrameStreamHandle,
  LogStreamHandle,
  SimulatorBackend,
  VideoStreamCallbacks,
  VideoStreamHandle,
} from './backend.js';
import type { NativeHelperPaths } from './native-helpers.js';
import { renderDeviceFrame } from './device-frames.js';
import { isUnloadedApp, SimAxError, startSimAx, type DeviceTypeScreen, type SimAxSession, type SimAxTree } from './sim-ax.js';
import { startSimInput, type SimInputCallbacks, type SimInputSession } from './sim-input.js';
import { chromeFolder, maskFile, readScreens, type SimScreen } from './devicectl.js';
import { startSimStream } from './sim-stream.js';
import { AxeBackend } from './axe-backend.js';
import { probeEnvironment, probeEnvironmentAsync } from './env-check.js';
import { InteractionCoordinator } from './lease.js';
import { MockBackend } from './mock-backend.js';
import { SimctlBackend } from './simctl-backend.js';

/**
 * How long a read keeps trying while the app in front is loading its accessibility support, or while no app is in
 * front yet (right after a boot).
 */
const TREE_RETRY_MS = 5000;
/** The longest a fold waits for SpringBoard to drop the screen it left, which takes it about three seconds. */
const SETTLE_TREE_MS = 5000;
/**
 * After the agent reads the active simulator's logs, how long a stream of its installed apps' log keeps running, so
 * that later reads answer from what it holds instead of reading the log afresh (about a second each).
 */
const AGENT_LOG_MS = 5 * 60_000;

/**
 * Turns on the simulator's app accessibility setting (through the in-simulator helper); resolves to whether it is
 * on, or false when that is not possible.
 */
export type AppAccessibilityWaker = (udid: string) => Promise<boolean>;

export class BackendManager {
  private env: EnvStatus;
  private demoMode: boolean;
  private activeBackend: SimulatorBackend;
  private activeUdid: string | null = null;
  private preferredUdid: string | null = null;
  private devicesCache: DeviceInfo[] = [];
  /** The running log stream: its simulator and whether it takes system processes (see syncLogStream). */
  private logStream: { udid: string; includeSystem: boolean; handle: LogStreamHandle } | null = null;
  /** The log stream the panes want: where its lines go, and whether it takes system processes (see ensureLogStream). */
  private paneLog: { onEntry: (entry: LogEntry) => void; includeSystem: boolean } | null = null;
  /** The simulator whose logs the agent read last, and until when that keeps a stream of it running (see readLogs). */
  private agentLog: { udid: string; until: number; timer: NodeJS.Timeout } | null = null;
  /** A foldable's two screens as devicectl last read them, and the one in use (lit); the inner one's size replaces the cover's. */
  /** A foldable's screens as last read, the screen in use, and when that read started. */
  private foldScreens = new Map<string, { cover: SimScreen; inner: SimScreen; lit: FoldScreen; readAt: number }>();
  /** A foldable's hinge angle: the one last asked for, or else as the in-simulator helper reads it. */
  private foldHinges = new Map<string, number>();
  /** Simulators this manager is booting; they read as Booting until simctl reports them booted. */
  private booting = new Set<string>();
  /** Interface orientation reported from inside a booted simulator; it overrides the driver's guess. */
  private liveOrientations = new Map<string, UIKitOrientation>();
  /** The native helpers once compiled (null until then, or for one that failed to build). */
  private nativeHelpers: NativeHelperPaths = { simStream: null, simInput: null, simAx: null };
  /** Set once the native helpers have been built (or failed to build); until then the AXe driver does not measure. */
  private nativeHelpersKnown = false;
  /** One running element-tree reader per simulator, kept so later reads are fast. */
  private treeReaders = new Map<string, SimAxSession>();
  private appAccessibilityWaker: AppAccessibilityWaker | null = null;
  private frameCacheDir: string | null = null;
  /** Each simulator model's screen as CoreSimulator defines it; it replaces the name-based table. */
  private deviceTypes = new Map<string, DeviceTypeScreen>();
  /** Portrait-normalized logical screen size read from the element tree's root; it overrides the model table. */
  private measuredScreens = new Map<string, { width: number; height: number }>();
  readonly coordinator = new InteractionCoordinator();
  private changeListeners = new Set<() => void>();

  constructor(initialDemoMode = process.env.SIM_MOCK === '1') {
    this.env = probeEnvironment();
    this.demoMode = initialDemoMode;
    this.activeBackend = this.createBackend();
  }

  /**
   * Calls `listener` after anything the panes show may have changed: the environment, the devices, the active one,
   * a foldable's hinge or screen in use, what the plugin can do. Returns a function that stops the calls.
   */
  onChange(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  private changed(): void {
    for (const listener of this.changeListeners) listener();
  }

  private createBackend(): SimulatorBackend {
    if (this.demoMode) {
      return new MockBackend();
    }
    if (this.env.state === 'ready' && this.env.axeInstalled && this.env.axePath) {
      const axe = new AxeBackend(this.env.axePath);
      axe.measureScreensOnList = this.nativeHelpersKnown && !this.nativeHelpers.simAx;
      return axe;
    }
    return new SimctlBackend();
  }

  /** Checks the environment again (Xcode, its license, runtimes, AXe) without blocking the server, and swaps the driver to match. */
  async refreshEnv(): Promise<EnvStatus> {
    const next = await probeEnvironmentAsync();
    const prevKind = this.activeBackend.capabilities.kind;
    this.env = next;
    if (!this.demoMode) {
      const desiredKind = next.state === 'ready' && next.axeInstalled && next.axePath ? 'axe' : 'simctl';
      if (desiredKind !== prevKind) {
        this.activeBackend.dispose();
        this.activeBackend = this.createBackend();
      }
    }
    this.changed();
    return this.env;
  }

  getEnv(): EnvStatus {
    return this.env;
  }

  isDemoMode(): boolean {
    return this.demoMode;
  }

  setDemoMode(enabled: boolean): void {
    if (this.demoMode === enabled) return;
    this.endLogStreams();
    this.stopTreeReaders();
    this.activeBackend.dispose();
    this.demoMode = enabled;
    this.activeUdid = null;
    this.devicesCache = [];
    this.activeBackend = this.createBackend();
    this.changed();
  }

  getBackend(): SimulatorBackend {
    return this.activeBackend;
  }

  /**
   * What the plugin can do with the active driver and the native helpers together. With both the input and the
   * element-tree helpers built, it needs nothing else for input and inspection.
   */
  getCapabilities(): BackendCapabilities {
    const base = this.activeBackend.capabilities;
    if (base.kind === 'mock') return base;
    const nativeInput = Boolean(this.nativeHelpers.simInput);
    const nativeTree = Boolean(this.nativeHelpers.simAx);
    if (!nativeInput && !nativeTree) return base;
    const native = nativeInput && nativeTree;
    return {
      ...base,
      kind: native ? 'native' : base.kind,
      label: native ? 'Interactive' : base.label,
      interactiveInput: base.interactiveInput || nativeInput,
      rotation: base.rotation || nativeInput,
      accessibilityTree: base.accessibilityTree || nativeTree,
    };
  }

  async refreshDevices(): Promise<DeviceInfo[]> {
    if (!this.demoMode && this.env.state !== 'ready') {
      this.devicesCache = [];
      this.activeUdid = null;
      this.changed();
      return [];
    }
    try {
      this.devicesCache = await this.activeBackend.listDevices();
    } catch {
      this.devicesCache = [];
    }
    for (const device of this.devicesCache) {
      if (this.booting.has(device.udid) && device.state === 'Shutdown') device.state = 'Booting';
      if (device.state !== 'Booted') {
        this.liveOrientations.delete(device.udid);
        this.stopTreeReader(device.udid);
      }
      const live = this.liveOrientations.get(device.udid);
      if (live) device.orientation = toPortraitOrLandscape(live);
      const type = device.deviceTypeIdentifier ? this.deviceTypes.get(device.deviceTypeIdentifier) : undefined;
      if (type) {
        device.screenPoints = { ...type.screenPoints };
        if (type.family) device.family = type.family;
      }
      const measured = this.measuredScreens.get(device.udid);
      if (measured) device.screenPoints = { ...device.screenPoints, ...measured };
      this.applyFold(device);
    }
    if (this.activeUdid && !this.devicesCache.some((d) => d.udid === this.activeUdid)) {
      this.activeUdid = null;
    }
    if (!this.activeUdid && this.devicesCache.length > 0) {
      // The simulator last chosen in a pane while it runs, else one that runs, else the one last chosen.
      const chosen = this.devicesCache.find((d) => d.udid === this.preferredUdid);
      const booted = this.devicesCache.find((d) => d.state === 'Booted');
      this.activeUdid = ((chosen?.state === 'Booted' ? chosen : undefined) ?? booted ?? chosen ?? this.devicesCache[0]).udid;
    }
    this.changed();
    return this.devicesCache;
  }

  /** The simulator last chosen in a pane (kept with the plugin's settings), to show again when the plugin starts. */
  setPreferredUdid(udid: string | undefined): void {
    this.preferredUdid = udid ?? null;
  }

  /** Boots a simulator; until it is booted, device lists report it as Booting. */
  async bootDevice(udid: string): Promise<DeviceInfo> {
    this.booting.add(udid);
    const cached = this.devicesCache.find((d) => d.udid === udid);
    if (cached && cached.state === 'Shutdown') cached.state = 'Booting';
    this.changed();
    try {
      return await this.activeBackend.boot(udid);
    } finally {
      this.booting.delete(udid);
      await this.refreshDevices().catch(() => {});
    }
  }

  /** Re-reads the active simulator's logical screen size (e.g. after a foldable changes screens). */
  async remeasureActiveScreen(): Promise<void> {
    const udid = this.activeUdid;
    if (!udid) return;
    try {
      if (this.treeReaderFor(udid)) {
        this.recordScreen(udid, await this.describeUi(udid));
      } else if (this.activeBackend.measureScreen) {
        await this.activeBackend.measureScreen(udid);
      }
    } catch {}
  }

  /** The application element covers the whole screen; one not anchored at the origin is not used. */
  private recordScreen(udid: string, root: AxNode): void {
    if (this.foldScreen(udid) === 'inner') return;  // an open foldable's tree root still has the cover screen's size
    const { x, y, width, height } = root.frame;
    if (x !== 0 || y !== 0 || width <= 0 || height <= 0) return;
    const measured = { width: Math.min(width, height), height: Math.max(width, height) };
    this.measuredScreens.set(udid, measured);
    const device = this.devicesCache.find((d) => d.udid === udid);
    if (device) device.screenPoints = { ...device.screenPoints, ...measured };
    this.changed();
  }

  /** Screens of the simulator models, read from CoreSimulator once the native helper is built. */
  setDeviceTypes(types: Map<string, DeviceTypeScreen>): void {
    this.deviceTypes = types;
    this.changed();
  }

  /** Where rendered device frames are kept (in the plugin's data folder). */
  setFrameCacheDir(dir: string): void {
    this.frameCacheDir = dir;
  }

  /**
   * The device's frame drawn from Xcode's artwork, or null without the helper or the artwork: the model's frame, or
   * for `inner`, the frame of a foldable's inner screen (drawn around its panel, which the system turns a quarter).
   */
  async deviceFrame(udid: string, screen: FoldScreen = 'cover'): Promise<DeviceFrame | null> {
    const device = this.devicesCache.find((d) => d.udid === udid);
    const type = device?.deviceTypeIdentifier ? this.deviceTypes.get(device.deviceTypeIdentifier) : undefined;
    if (this.demoMode || !type || !this.nativeHelpers.simAx || !this.frameCacheDir) return null;
    if (screen === 'cover') return renderDeviceFrame(this.nativeHelpers.simAx, type, this.frameCacheDir);
    const inner = this.foldScreens.get(udid)?.inner;
    if (!inner) return null;
    const inPoints = (pixels: number) => Math.round(pixels / inner.scale);
    return renderDeviceFrame(
      this.nativeHelpers.simAx,
      {
        screenPoints: { width: inPoints(inner.pixels.width), height: inPoints(inner.pixels.height), scale: inner.scale },
        family: type.family,
        chromePath: chromeFolder(inner.chromeIdentifier),
        screenMaskPath: maskFile(inner.maskIdentifier, type.screenMaskPath),
        quarterTurns: inner.quarterTurns,
      },
      this.frameCacheDir,
    );
  }

  /** Reads a booted simulator's screens with devicectl (overridden in tests). */
  protected readScreens(udid: string): Promise<SimScreen[] | null> {
    return readScreens(udid, this.env.developerDir);
  }

  /**
   * Reads which of a foldable's screens is in use and records it; resolves to true when that changed. With one screen
   * lit, that one. While the hinge moves both are lit, and the one left can stay lit for seconds after a switch; then
   * devicectl's active mark tells which one the system shows its interface on (with one screen lit the mark can be
   * stale, as after a wake). Other devices (one screen) change nothing.
   */
  async refreshFoldScreens(udid: string): Promise<boolean> {
    const readAt = Date.now();
    const screens = await this.readScreens(udid);
    const cover = screens?.find((s) => s.primary);
    const inner = screens?.find((s) => !s.primary);
    if (!cover || !inner) return false;
    const before = this.foldScreens.get(udid)?.lit;
    const hinge = this.foldHinges.get(udid);
    // The one lit. While both are (the hinge moving, or just stopped) or neither is (asleep), the one marked active;
    // without that mark, the one the hinge calls for.
    const lit: FoldScreen =
      cover.lit !== inner.lit
        ? inner.lit
          ? 'inner'
          : 'cover'
        : cover.active !== inner.active
          ? inner.active
            ? 'inner'
            : 'cover'
          : hinge !== undefined
            ? hinge >= 90
              ? 'inner'
              : 'cover'
            : (before ?? 'cover');
    this.foldScreens.set(udid, { cover, inner, lit, readAt });
    const device = this.devicesCache.find((d) => d.udid === udid);
    if (device) {
      if (before !== lit && lit === 'cover') {
        // Back to the cover screen: the model's own screen, as when listed.
        const type = device.deviceTypeIdentifier ? this.deviceTypes.get(device.deviceTypeIdentifier) : undefined;
        if (type) device.screenPoints = { ...type.screenPoints };
      }
      this.applyFold(device);
    }
    this.changed();
    return before !== lit;
  }

  /** Records a foldable's hinge angle; returns true when it moved by a degree or more. */
  setFoldHinge(udid: string, degrees: number): boolean {
    const before = this.foldHinges.get(udid);
    this.foldHinges.set(udid, degrees);
    const device = this.devicesCache.find((d) => d.udid === udid);
    if (device) this.applyFold(device);
    this.changed();
    return before === undefined || Math.abs(before - degrees) >= 1;
  }

  /** How the system turns a foldable's inner screen, as a UIKit orientation (null before its screens are read). */
  innerScreenTurn(udid: string): UIKitOrientation | null {
    const turns = this.foldScreens.get(udid)?.inner.quarterTurns;
    return turns === undefined ? null : ([1, 4, 2, 3] as const)[turns];
  }

  /** The screen a foldable uses now (`cover` for any other device). */
  foldScreen(udid: string): FoldScreen {
    return this.foldScreens.get(udid)?.lit ?? 'cover';
  }

  /**
   * When the last read of a foldable's screens, which found them settled (only the screen in use lit), started; null
   * when it found them otherwise. While the hinge moves, and for about a second after it stops, both screens are lit;
   * then either SpringBoard has moved to the other screen or it stays. A read takes a tenth of a second to seconds,
   * so what it saw is from no earlier than its start.
   */
  foldSettledAt(udid: string): number | null {
    const screens = this.foldScreens.get(udid);
    if (!screens) return null;
    const inUse = screens.lit === 'inner' ? screens.inner : screens.cover;
    const other = screens.lit === 'inner' ? screens.cover : screens.inner;
    return inUse.lit && !other.lit ? screens.readAt : null;
  }

  /** A foldable's position, hinge angle and screen in use, or null before its screens have been read (or for another device). */
  foldState(udid: string): FoldState | null {
    const screens = this.foldScreens.get(udid);
    if (!screens) return null;
    const hinge = this.foldHinges.get(udid) ?? (screens.lit === 'inner' ? 180 : 0);
    return { position: foldPositionAt(hinge), hinge, screen: screens.lit };
  }

  private applyFold(device: DeviceInfo): void {
    if (device.state !== 'Booted') {
      this.foldScreens.delete(device.udid);
      this.foldHinges.delete(device.udid);
      return;
    }
    const state = this.foldState(device.udid);
    const screens = this.foldScreens.get(device.udid);
    if (!state || !screens) return;
    device.fold = state;
    if (state.screen === 'inner') {
      const { pixels, scale } = screens.inner;
      const width = Math.round(Math.min(pixels.width, pixels.height) / scale);
      const height = Math.round(Math.max(pixels.width, pixels.height) / scale);
      device.screenPoints = { width, height, scale };
    }
  }

  /** Lets the element-tree reader ask for the simulator's app accessibility setting to be turned on. */
  setAppAccessibilityWaker(waker: AppAccessibilityWaker | null): void {
    this.appAccessibilityWaker = waker;
  }

  /**
   * The element tree of the app in front, read by the native helper when it is built, otherwise (or when it fails)
   * by the driver. The simulator's app accessibility setting is turned on first, and an app that is still loading
   * its accessibility support gets a moment to finish.
   */
  async describeUi(udid: string): Promise<AxNode> {
    return (await this.readUi(udid)).root;
  }

  private async readUi(udid: string): Promise<SimAxTree> {
    const reader = this.treeReaderFor(udid);
    const driverCanRead = this.activeBackend.capabilities.accessibilityTree;
    const fromDriver = async (): Promise<SimAxTree> => ({ root: await this.activeBackend.describeUi(udid), process: null });
    if (!reader) return fromDriver();
    try {
      const settingOn = this.appAccessibilityWaker ? await this.appAccessibilityWaker(udid).catch(() => false) : false;
      const deadline = Date.now() + TREE_RETRY_MS;
      let read: SimAxTree;
      for (;;) {
        try {
          read = await reader.readTree();
          // An app that is not loaded only loads once the setting is on; waiting helps only then.
          if (!settingOn || !isUnloadedApp(read.root) || Date.now() >= deadline) break;
        } catch (err) {
          if (!(err instanceof SimAxError && err.retry) || Date.now() >= deadline) throw err;
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      if (!isUnloadedApp(read.root)) return { root: this.uprightTree(udid, read), process: read.process };
      if (!driverCanRead) {
        throw new Error(
          'The app in front has not made its accessibility elements available yet. Try again in a moment; if it persists, relaunch the app.',
        );
      }
    } catch (err) {
      if (!driverCanRead) throw err;
    }
    return fromDriver();
  }

  /**
   * SpringBoard reports its elements in the panel's portrait coordinates whatever the interface orientation (seen on
   * an iPad's home screen in landscape and on an open foldable's inner screen), while apps report theirs in the
   * upright screen. This turns SpringBoard's elements upright. An open foldable's root also keeps the panel's or the
   * cover screen's size, so it gets the upright screen's size: the space taps, swipes and screenshots use.
   */
  private uprightTree(udid: string, { root, process }: SimAxTree): AxNode {
    const device = this.devicesCache.find((d) => d.udid === udid);
    if (!device) return root;
    const orientation = this.liveOrientations.get(udid) ?? null;
    const turn = process === 'SpringBoard' && orientation !== null && orientation !== 1;
    if (!turn && this.foldScreen(udid) !== 'inner') return root;
    const short = Math.min(device.screenPoints.width, device.screenPoints.height);
    const long = Math.max(device.screenPoints.width, device.screenPoints.height);
    const panel = { width: short, height: long };
    const upright = isLandscape(orientation) ? { width: long, height: short } : panel;
    const turned = (node: AxNode): AxNode => ({
      ...node,
      frame: fromPanelRect(node.frame, orientation, panel),
      children: node.children?.map(turned),
    });
    return { ...root, frame: { x: 0, y: 0, ...upright }, children: turn ? root.children?.map(turned) : root.children };
  }

  /**
   * For a few seconds after a foldable closes, SpringBoard lists the inner screen's home screen next to the cover's,
   * so a label could resolve to an element that is not on screen. Waits, up to timeoutMs, until SpringBoard's tree
   * has no element entirely outside the screen; an app's tree is used as it is.
   */
  async waitForSettledTree(udid: string, timeoutMs = SETTLE_TREE_MS): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const read = await this.readUi(udid).catch(() => null);
      const device = this.devicesCache.find((d) => d.udid === udid);
      if (!read || !device || read.process !== 'SpringBoard') return;
      const tree = read.root;
      const short = Math.min(device.screenPoints.width, device.screenPoints.height);
      const long = Math.max(device.screenPoints.width, device.screenPoints.height);
      const screen = device.orientation === 'landscape' ? { width: long, height: short } : { width: short, height: long };
      const offScreen = (f: AxNode['frame']) => f.x >= screen.width || f.y >= screen.height || f.x + f.width <= 0 || f.y + f.height <= 0;
      if (!tree.children?.some((child) => offScreen(child.frame)) || Date.now() >= deadline) return;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  /**
   * A screenshot upright for the app on screen. With the native helper and the app's orientation known, a JPEG read
   * straight from the screen buffer (tens of milliseconds); otherwise simctl's PNG.
   */
  async captureScreen(udid: string, onScreen: UIKitOrientation | null): Promise<FramePayload> {
    const reader = onScreen ? this.treeReaderFor(udid) : null;
    if (reader && onScreen) {
      try {
        return await reader.screenshot(clockwiseDegrees(onScreen), undefined, this.foldScreen(udid) === 'inner');
      } catch {}  // simctl below
    }
    return this.activeBackend.screenshot(udid);
  }

  /** The running tree reader for `udid`, starting one if needed; null when the native helper is not available. */
  private treeReaderFor(udid: string): SimAxSession | null {
    if (this.demoMode || this.env.state !== 'ready' || !this.nativeHelpers.simAx) return null;
    const running = this.treeReaders.get(udid);
    if (running && !running.ended) return running;
    const reader = this.startTreeReader(udid);
    if (reader) this.treeReaders.set(udid, reader);
    return reader;
  }

  /** Starts the native tree reader (overridden in tests). */
  protected startTreeReader(udid: string): SimAxSession | null {
    const binary = this.nativeHelpers.simAx;
    if (!binary) return null;
    const reader: SimAxSession = startSimAx(binary, udid, this.env.developerDir, {
      onExit: () => {
        if (this.treeReaders.get(udid) === reader) this.treeReaders.delete(udid);
      },
    });
    return reader;
  }

  private stopTreeReader(udid: string): void {
    const reader = this.treeReaders.get(udid);
    this.treeReaders.delete(udid);
    reader?.stop();
  }

  private stopTreeReaders(): void {
    for (const udid of [...this.treeReaders.keys()]) this.stopTreeReader(udid);
  }

  /** Records the interface orientation of the app on screen, as the in-simulator helper reports it. */
  setLiveOrientation(udid: string, orientation: UIKitOrientation): void {
    this.liveOrientations.set(udid, orientation);
    const device = this.devicesCache.find((d) => d.udid === udid);
    if (device) device.orientation = toPortraitOrLandscape(orientation);
    this.changed();
  }

  getActiveUdid(): string | null {
    return this.activeUdid;
  }

  getActiveDevice(): DeviceInfo | null {
    if (!this.activeUdid) return null;
    return this.devicesCache.find((d) => d.udid === this.activeUdid) ?? null;
  }

  getDevicesCache(): DeviceInfo[] {
    return this.devicesCache;
  }

  setActiveUdid(udid: string): void {
    if (this.activeUdid !== udid) {
      this.paneLog = null;  // the panes follow the new simulator's log once they ask for it
      this.activeUdid = udid;
      this.syncLogStream();
      this.changed();
    }
  }

  /**
   * Follows the active simulator's log for the panes, sending each line to `onEntry`; with `includeSystem`, iOS system
   * processes' lines too. A stream already following that simulator with that scope keeps running, so the lines it
   * holds stay.
   */
  ensureLogStream(onEntry: (entry: LogEntry) => void, includeSystem = false): void {
    if (!this.activeUdid) return;
    this.paneLog = { onEntry, includeSystem };
    this.syncLogStream();
  }

  /** The panes no longer follow the log; a stream the agent's recent reads keep stays (see readLogs). */
  stopLogStream(): void {
    this.paneLog = null;
    this.syncLogStream();
  }

  /**
   * Reads a simulator's recent logs for the agent. Reading the active simulator's keeps a stream of its installed apps'
   * log running for AGENT_LOG_MS after the read, so later reads answer from what it holds; the log is read afresh only
   * for the part of their window before it started (or with system processes, which such a stream does not take).
   */
  async readLogs(
    udid: string,
    options: { sinceSeconds?: number; processFilter?: string; limit?: number; includeSystem?: boolean } = {},
  ): Promise<LogEntry[]> {
    if (udid === this.activeUdid && !this.demoMode) {
      if (this.agentLog) clearTimeout(this.agentLog.timer);
      const timer = setTimeout(() => this.syncLogStream(), AGENT_LOG_MS + 100);
      timer.unref?.();
      this.agentLog = { udid, until: Date.now() + AGENT_LOG_MS, timer };
      this.syncLogStream();
    }
    return this.activeBackend.getRecentLogs(udid, options);
  }

  /**
   * Runs the one log stream wanted now: the active simulator's, with system processes if the panes show them, while the
   * panes follow it or the agent read it within AGENT_LOG_MS. A stream already running that way keeps running.
   */
  private syncLogStream(): void {
    const udid = this.activeUdid;
    const agentReads = udid !== null && this.agentLog?.udid === udid && Date.now() < this.agentLog.until;
    const wanted = udid && (this.paneLog || agentReads) ? { udid, includeSystem: this.paneLog?.includeSystem ?? false } : null;
    const running = this.logStream;
    if (running && wanted && running.udid === wanted.udid && running.includeSystem === wanted.includeSystem) return;
    if (running) {
      this.logStream = null;
      running.handle.stop();
    }
    if (!wanted) return;
    const handle = this.activeBackend.startLogStream(wanted.udid, (entry) => this.paneLog?.onEntry(entry), { includeSystem: wanted.includeSystem });
    this.logStream = { ...wanted, handle };
  }

  /** Stops the log stream whoever wants it (the driver is going away). */
  private endLogStreams(): void {
    if (this.agentLog) clearTimeout(this.agentLog.timer);
    this.agentLog = null;
    this.paneLog = null;
    this.syncLogStream();
  }

  startFrameStream(
    onFrame: (frame: FramePayload) => void,
    onError: (err: Error) => void,
  ): FrameStreamHandle | null {
    if (!this.activeUdid) return null;
    return this.activeBackend.startFrameStream(this.activeUdid, onFrame, onError);
  }

  setNativeHelpers(paths: NativeHelperPaths): void {
    this.stopTreeReaders();
    this.nativeHelpers = { simStream: paths.simStream, simInput: paths.simInput, simAx: paths.simAx };
    this.nativeHelpersKnown = true;
    if (this.activeBackend instanceof AxeBackend) this.activeBackend.measureScreensOnList = !paths.simAx;
    this.changed();
  }

  /**
   * Starts the native H.264 stream for the active simulator, or returns null when it is not available
   * (demo mode, environment not ready, non-macOS, or the helper is not built yet). A foldable's stream captures
   * `screen`, by default the one lit now.
   */
  /** Streams the active simulator's screen (a foldable's `screen`) as H.264, encoded at `scale` times its size. */
  startVideoStream(callbacks: VideoStreamCallbacks, screen?: FoldScreen, scale = 1): VideoStreamHandle | null {
    if (this.demoMode || this.env.state !== 'ready' || !this.activeUdid) return null;
    const binary = this.nativeHelpers.simStream;
    if (!binary) return null;
    return startSimStream(binary, this.activeUdid, this.env.developerDir, callbacks, screen ?? this.foldScreen(this.activeUdid), scale);
  }

  /**
   * Starts the in-simulator input helper for the active simulator, or returns null when it is not available
   * (demo mode, environment not ready, non-macOS, or the helper is not built yet).
   */
  startSimInput(callbacks: SimInputCallbacks = {}): SimInputSession | null {
    if (this.demoMode || this.env.state !== 'ready' || !this.activeUdid) return null;
    const binary = this.nativeHelpers.simInput;
    if (!binary) return null;
    return startSimInput(binary, this.activeUdid, callbacks);
  }

  dispose(): void {
    this.endLogStreams();
    this.stopTreeReaders();
    this.activeBackend.dispose();
  }

  /** Stops everything and waits for the driver's child processes (AXe) to exit. */
  async shutdown(): Promise<void> {
    this.endLogStreams();
    this.stopTreeReaders();
    if (this.activeBackend.disposeAndWait) await this.activeBackend.disposeAndWait();
    else this.activeBackend.dispose();
  }
}
