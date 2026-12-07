import { clockwiseDegrees, type UIKitOrientation } from '../shared/orientation.js';
import type { AxNode, BackendCapabilities, DeviceFrame, DeviceInfo, EnvStatus, FramePayload, Orientation } from '../shared/types.js';
import type {
  FrameStreamHandle,
  LogStreamHandle,
  SimulatorBackend,
  VideoStreamCallbacks,
  VideoStreamHandle,
} from './backend.js';
import type { NativeHelperPaths } from './native-helpers.js';
import { renderDeviceFrame } from './device-frames.js';
import { isUnloadedApp, SimAxError, startSimAx, type DeviceTypeScreen, type SimAxSession } from './sim-ax.js';
import { startSimInput, type SimInputCallbacks, type SimInputSession } from './sim-input.js';
import { startSimStream } from './sim-stream.js';
import { AxeBackend } from './axe-backend.js';
import { probeEnvironment } from './env-check.js';
import { InteractionCoordinator } from './lease.js';
import { MockBackend } from './mock-backend.js';
import { SimctlBackend } from './simctl-backend.js';

/**
 * How long a read keeps trying while the app in front is loading its accessibility support, or while no app is in
 * front yet (right after a boot).
 */
const TREE_RETRY_MS = 5000;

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
  private devicesCache: DeviceInfo[] = [];
  private logHandle: LogStreamHandle | null = null;
  /** Simulators this manager is booting; they read as Booting until simctl reports them booted. */
  private booting = new Set<string>();
  /** Interface orientation reported from inside a booted simulator; it overrides the driver's guess. */
  private liveOrientations = new Map<string, Orientation>();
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

  constructor(initialDemoMode = process.env.SIM_MOCK === '1') {
    this.env = probeEnvironment();
    this.demoMode = initialDemoMode;
    this.activeBackend = this.createBackend();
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

  refreshEnv(): EnvStatus {
    const next = probeEnvironment();
    const prevKind = this.activeBackend.capabilities.kind;
    this.env = next;
    if (!this.demoMode) {
      const desiredKind = next.state === 'ready' && next.axeInstalled && next.axePath ? 'axe' : 'simctl';
      if (desiredKind !== prevKind) {
        this.activeBackend.dispose();
        this.activeBackend = this.createBackend();
      }
    }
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
    this.stopLogStream();
    this.stopTreeReaders();
    this.activeBackend.dispose();
    this.demoMode = enabled;
    this.activeUdid = null;
    this.devicesCache = [];
    this.activeBackend = this.createBackend();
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
      if (live) device.orientation = live;
      const type = device.deviceTypeIdentifier ? this.deviceTypes.get(device.deviceTypeIdentifier) : undefined;
      if (type) {
        device.screenPoints = { ...type.screenPoints };
        if (type.family) device.family = type.family;
      }
      const measured = this.measuredScreens.get(device.udid);
      if (measured) device.screenPoints = { ...device.screenPoints, ...measured };
    }
    if (this.activeUdid && !this.devicesCache.some((d) => d.udid === this.activeUdid)) {
      this.activeUdid = null;
    }
    if (!this.activeUdid && this.devicesCache.length > 0) {
      const booted = this.devicesCache.find((d) => d.state === 'Booted');
      this.activeUdid = (booted ?? this.devicesCache[0]).udid;
    }
    return this.devicesCache;
  }

  /** Boots a simulator; until it is booted, device lists report it as Booting. */
  async bootDevice(udid: string): Promise<DeviceInfo> {
    this.booting.add(udid);
    const cached = this.devicesCache.find((d) => d.udid === udid);
    if (cached && cached.state === 'Shutdown') cached.state = 'Booting';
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
    const { x, y, width, height } = root.frame;
    if (x !== 0 || y !== 0 || width <= 0 || height <= 0) return;
    const measured = { width: Math.min(width, height), height: Math.max(width, height) };
    this.measuredScreens.set(udid, measured);
    const device = this.devicesCache.find((d) => d.udid === udid);
    if (device) device.screenPoints = { ...device.screenPoints, ...measured };
  }

  /** Screens of the simulator models, read from CoreSimulator once the native helper is built. */
  setDeviceTypes(types: Map<string, DeviceTypeScreen>): void {
    this.deviceTypes = types;
  }

  /** Where rendered device frames are kept (in the plugin's data folder). */
  setFrameCacheDir(dir: string): void {
    this.frameCacheDir = dir;
  }

  /** The device's frame drawn from Xcode's artwork for its model, or null without the helper or the artwork. */
  async deviceFrame(udid: string): Promise<DeviceFrame | null> {
    const device = this.devicesCache.find((d) => d.udid === udid);
    const type = device?.deviceTypeIdentifier ? this.deviceTypes.get(device.deviceTypeIdentifier) : undefined;
    if (this.demoMode || !type || !this.nativeHelpers.simAx || !this.frameCacheDir) return null;
    return renderDeviceFrame(this.nativeHelpers.simAx, type, this.frameCacheDir);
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
    const reader = this.treeReaderFor(udid);
    const driverCanRead = this.activeBackend.capabilities.accessibilityTree;
    if (!reader) return this.activeBackend.describeUi(udid);
    try {
      const settingOn = this.appAccessibilityWaker ? await this.appAccessibilityWaker(udid).catch(() => false) : false;
      const deadline = Date.now() + TREE_RETRY_MS;
      let tree: AxNode;
      for (;;) {
        try {
          tree = await reader.readTree();
          // An app that is not loaded only loads once the setting is on; waiting helps only then.
          if (!settingOn || !isUnloadedApp(tree) || Date.now() >= deadline) break;
        } catch (err) {
          if (!(err instanceof SimAxError && err.retry) || Date.now() >= deadline) throw err;
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      if (!isUnloadedApp(tree)) return tree;
      if (!driverCanRead) {
        throw new Error(
          'The app in front has not made its accessibility elements available yet. Try again in a moment; if it persists, relaunch the app.',
        );
      }
    } catch (err) {
      if (!driverCanRead) throw err;
    }
    return this.activeBackend.describeUi(udid);
  }

  /**
   * A screenshot upright for the app on screen. With the native helper and the app's orientation known, a JPEG read
   * straight from the screen buffer (tens of milliseconds); otherwise simctl's PNG.
   */
  async captureScreen(udid: string, onScreen: UIKitOrientation | null): Promise<FramePayload> {
    const reader = onScreen ? this.treeReaderFor(udid) : null;
    if (reader && onScreen) {
      try {
        return await reader.screenshot(clockwiseDegrees(onScreen));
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

  /** Records the orientation of the app on screen; returns true when the reported orientation changed. */
  setLiveOrientation(udid: string, orientation: Orientation): boolean {
    const device = this.devicesCache.find((d) => d.udid === udid);
    const changed = (this.liveOrientations.get(udid) ?? device?.orientation) !== orientation;
    this.liveOrientations.set(udid, orientation);
    if (device) device.orientation = orientation;
    return changed;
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
      this.stopLogStream();
      this.activeUdid = udid;
    }
  }

  ensureLogStream(onEntry: (entry: import('../shared/types.js').LogEntry) => void): void {
    if (!this.activeUdid) return;
    this.stopLogStream();
    this.logHandle = this.activeBackend.startLogStream(this.activeUdid, onEntry);
  }

  stopLogStream(): void {
    if (this.logHandle) {
      this.logHandle.stop();
      this.logHandle = null;
    }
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
  }

  /**
   * Starts the native H.264 stream for the active simulator, or returns null when it is not available
   * (demo mode, environment not ready, non-macOS, or the helper is not built yet).
   */
  startVideoStream(callbacks: VideoStreamCallbacks): VideoStreamHandle | null {
    if (this.demoMode || this.env.state !== 'ready' || !this.activeUdid) return null;
    const binary = this.nativeHelpers.simStream;
    if (!binary) return null;
    return startSimStream(binary, this.activeUdid, this.env.developerDir, callbacks);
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
    this.stopLogStream();
    this.stopTreeReaders();
    this.activeBackend.dispose();
  }

  /** Stops everything and waits for the driver's child processes (AXe) to exit. */
  async shutdown(): Promise<void> {
    this.stopLogStream();
    this.stopTreeReaders();
    if (this.activeBackend.disposeAndWait) await this.activeBackend.disposeAndWait();
    else this.activeBackend.dispose();
  }
}
