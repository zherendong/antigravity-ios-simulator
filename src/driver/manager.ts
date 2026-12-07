import type { DeviceInfo, EnvStatus, FramePayload } from '../shared/types.js';
import type {
  FrameStreamHandle,
  LogStreamHandle,
  SimulatorBackend,
  VideoStreamCallbacks,
  VideoStreamHandle,
} from './backend.js';
import { findSimInputBinary, startSimInput, type SimInputSession } from './sim-input.js';
import { findSimStreamBinary, startSimStream } from './sim-stream.js';
import { AxeBackend } from './axe-backend.js';
import { probeEnvironment } from './env-check.js';
import { InteractionCoordinator } from './lease.js';
import { MockBackend } from './mock-backend.js';
import { SimctlBackend } from './simctl-backend.js';

export class BackendManager {
  private env: EnvStatus;
  private demoMode: boolean;
  private activeBackend: SimulatorBackend;
  private activeUdid: string | null = null;
  private devicesCache: DeviceInfo[] = [];
  private logHandle: LogStreamHandle | null = null;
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
      return new AxeBackend(this.env.axePath);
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
    this.activeBackend.dispose();
    this.demoMode = enabled;
    this.activeUdid = null;
    this.devicesCache = [];
    this.activeBackend = this.createBackend();
  }

  getBackend(): SimulatorBackend {
    return this.activeBackend;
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
    if (this.activeUdid && !this.devicesCache.some((d) => d.udid === this.activeUdid)) {
      this.activeUdid = null;
    }
    if (!this.activeUdid && this.devicesCache.length > 0) {
      const booted = this.devicesCache.find((d) => d.state === 'Booted');
      this.activeUdid = (booted ?? this.devicesCache[0]).udid;
    }
    return this.devicesCache;
  }

  /** Asks the driver to re-read the active simulator's screen size (e.g. after a foldable changes screens). */
  async remeasureActiveScreen(): Promise<void> {
    const udid = this.activeUdid;
    if (!udid || !this.activeBackend.measureScreen) return;
    try {
      await this.activeBackend.measureScreen(udid);
    } catch {}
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

  /**
   * Starts the native H.264 stream for the active simulator, or returns null when it is not available
   * (demo mode, environment not ready, non-macOS, or the helper was not built).
   */
  startVideoStream(callbacks: VideoStreamCallbacks): VideoStreamHandle | null {
    if (this.demoMode || this.env.state !== 'ready' || !this.activeUdid) return null;
    const binary = findSimStreamBinary();
    if (!binary) return null;
    return startSimStream(binary, this.activeUdid, this.env.developerDir, callbacks);
  }

  /**
   * Starts the in-simulator touch helper for the active simulator, or returns null when it is not available
   * (demo mode, environment not ready, non-macOS, or the helper was not built).
   */
  startSimInput(onExit?: (reason: string) => void): SimInputSession | null {
    if (this.demoMode || this.env.state !== 'ready' || !this.activeUdid) return null;
    const binary = findSimInputBinary();
    if (!binary) return null;
    return startSimInput(binary, this.activeUdid, onExit);
  }

  dispose(): void {
    this.stopLogStream();
    this.activeBackend.dispose();
  }
}
