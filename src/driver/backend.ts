import type {
  Appearance,
  AxNode,
  BackendCapabilities,
  DeviceInfo,
  FramePayload,
  HardwareButton,
  LogEntry,
  Orientation,
  StatusBarOptions,
  VideoChunk,
  VideoConfig,
} from '../shared/types.js';

export interface FrameStreamHandle {
  stop(): void;
}

export interface LogStreamHandle {
  stop(): void;
}

export interface VideoStreamCallbacks {
  onConfig(config: VideoConfig): void;
  onChunk(chunk: VideoChunk): void;
  /** The stream ended unexpectedly; the caller should switch to image frames. */
  onError(err: Error): void;
}

export interface VideoStreamHandle {
  stop(): void;
  /** Ask for a keyframe soon (a viewer joined or lost sync). */
  requestKeyframe(): void;
}

export interface SimulatorBackend {
  readonly capabilities: BackendCapabilities;

  listDevices(): Promise<DeviceInfo[]>;
  boot(udid: string): Promise<DeviceInfo>;
  shutdown(udid: string): Promise<void>;
  install(udid: string, appPath: string): Promise<void>;
  launch(udid: string, bundleId: string, args?: string[]): Promise<{ pid?: number }>;
  terminate(udid: string, bundleId: string): Promise<void>;
  openUrl(udid: string, url: string): Promise<void>;
  setAppearance(udid: string, appearance: Appearance): Promise<void>;
  setStatusBar(udid: string, options: StatusBarOptions): Promise<void>;
  setLocation(udid: string, lat: number, lon: number): Promise<void>;
  setOrientation(udid: string, orientation: Orientation): Promise<void>;

  screenshot(udid: string): Promise<FramePayload>;
  startFrameStream(
    udid: string,
    onFrame: (frame: FramePayload) => void,
    onError: (err: Error) => void,
  ): FrameStreamHandle;

  tap(udid: string, x: number, y: number): Promise<void>;
  swipe(
    udid: string,
    fromX: number,
    fromY: number,
    toX: number,
    toY: number,
    durationMs?: number,
  ): Promise<void>;
  /**
   * Live touch: finger down returns a contact id that later moves and the lift refer to. Drivers without
   * it get the gesture replayed as a tap or swipe when the finger lifts.
   */
  touchDown?(udid: string, x: number, y: number): Promise<string>;
  touchMove?(udid: string, contact: string, x: number, y: number): Promise<void>;
  touchUp?(udid: string, contact: string, x: number, y: number): Promise<void>;
  typeText(udid: string, text: string): Promise<void>;
  pressKey(udid: string, key: string): Promise<void>;
  pressButton(udid: string, button: HardwareButton): Promise<void>;
  describeUi(udid: string): Promise<AxNode>;
  /** Re-reads the simulator's real logical screen size (drivers that can measure it). */
  measureScreen?(udid: string): Promise<void>;

  /** Logs from apps installed on the simulator, plus iOS system processes when includeSystem is set. */
  getRecentLogs(
    udid: string,
    options?: { sinceSeconds?: number; processFilter?: string; limit?: number; includeSystem?: boolean },
  ): Promise<LogEntry[]>;
  startLogStream(udid: string, onEntry: (entry: LogEntry) => void): LogStreamHandle;

  /** Like dispose, resolving once child processes have exited (used before the server process exits). */
  disposeAndWait?(): Promise<void>;
  dispose(): void;
}
