export type EnvState =
  | 'ready'
  | 'non_macos'
  | 'xcode_missing'
  | 'xcode_not_selected'
  | 'xcode_license_pending'
  | 'runtime_missing';

export interface EnvStatus {
  state: EnvState;
  platform: string;
  xcodeInstalled: boolean;
  xcodePath: string | null;
  developerDir: string | null;
  iosRuntimesCount: number;
  iosRuntimes: string[];
  axeInstalled: boolean;
  axePath: string | null;
  message: string;
  commands: {
    selectXcode?: string;
    acceptLicense?: string;
    downloadRuntime?: string;
    installAxe?: string;
  };
}

/** simctl alone; AXe for input and the element tree; the plugin's native helpers for both; or demo mode. */
export type BackendKind = 'simctl' | 'axe' | 'native' | 'mock';
export type Orientation = 'portrait' | 'landscape';
export type Appearance = 'light' | 'dark';

export interface BackendCapabilities {
  kind: BackendKind;
  label: string;
  liveStream: boolean;
  interactiveInput: boolean;
  accessibilityTree: boolean;
  rotation: boolean;
  logs: boolean;
  lifecycle: boolean;
}

export interface ScreenPoints {
  width: number;
  height: number;
  scale: number;
}

export interface DeviceInfo {
  udid: string;
  name: string;
  deviceTypeIdentifier?: string;
  runtime: string;
  state: 'Booted' | 'Shutdown' | 'Creating' | 'Booting' | 'Shutting Down' | string;
  screenPoints: ScreenPoints;
  orientation: Orientation;
  appearance?: Appearance;
  /** iPhone or iPad (from the device type); the pane draws the matching frame. */
  family?: DeviceFamily;
  /** A foldable's position, once the in-simulator helper has reported it. */
  fold?: FoldPosition;
}

export type DeviceFamily = 'iphone' | 'ipad';

/**
 * A model's frame, drawn from Xcode's device artwork, for the pane. Sizes are in points of the drawing; the screen
 * sits at (screenX, screenY). `screenMask` is the screen's shape (its corners), when Xcode has one.
 */
export interface DeviceFrame {
  image: string;
  width: number;
  height: number;
  screenX: number;
  screenY: number;
  screenWidth: number;
  screenHeight: number;
  screenMask?: string;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** A foldable's position: closed shows the cover screen; half open (the hinge at 130°) and open show the inner one. */
export type FoldPosition = 'closed' | 'half_open' | 'open';

export interface AxNode {
  type: string;
  label?: string;
  identifier?: string;
  value?: string;
  enabled?: boolean;
  hidden?: boolean;
  traits?: string[];
  frame: Rect;
  children?: AxNode[];
}

export interface UserStep {
  ts: string;
  kind: 'tap' | 'swipe' | 'pinch' | 'type' | 'key' | 'button' | 'rotate' | 'fold';
  summary: string;
  x?: number;
  y?: number;
}

export interface LogEntry {
  ts: string;
  level: 'debug' | 'info' | 'default' | 'error' | 'fault';
  process: string;
  message: string;
  /** 'app' for apps installed on the simulator (and their extensions), 'system' for iOS's own processes. */
  source: 'app' | 'system';
}

/** Hardware buttons supported cleanly across AXe and Mock backends. */
export type HardwareButton = 'home' | 'lock' | 'siri';

export interface FramePayload {
  seq: number;
  mimeType: 'image/jpeg' | 'image/png' | 'image/bmp';
  width: number;
  height: number;
  data: Buffer;
}

/** H.264 decoder configuration for one video stream (maps onto WebCodecs `VideoDecoderConfig`). */
export interface VideoConfig {
  /** RFC 6381 codec string, e.g. "avc1.640033". */
  codec: string;
  width: number;
  height: number;
  /** Base64 AVCDecoderConfigurationRecord (avcC); chunks are AVCC (length-prefixed NAL units). */
  description: string;
}

/** One encoded H.264 access unit. */
export interface VideoChunk {
  key: boolean;
  timestampUs: number;
  data: Buffer;
}

export interface StatusBarOptions {
  time?: string;
  batteryLevel?: number;
  batteryState?: 'charged' | 'charging' | 'discharging';
  wifiBars?: number;
  cellularBars?: number;
  clear?: boolean;
}

export interface PluginPrefs {
  lastUdid?: string;
  zoom?: number | 'fit';
  showBezel?: boolean;
  demoMode?: boolean;
  /** The log drawer also shows iOS system processes, not only apps installed on the simulator. */
  showSystemLogs?: boolean;
}

/** Public snapshot safe for model-visible results and clipboard export (no WS bearer token). */
export interface PublicAppSnapshot {
  env: EnvStatus;
  capabilities: BackendCapabilities;
  demoMode: boolean;
  devices: DeviceInfo[];
  activeUdid: string | null;
  activeDevice: DeviceInfo | null;
  prefs: PluginPrefs;
  /** Plugin version and the id of the build the server runs (a pane compares it with its own). */
  version: string;
  buildId: string;
}

/** App-only snapshot returned exclusively via visibility:["app"] tools. */
export interface PrivateAppSnapshot extends PublicAppSnapshot {
  wsUrl: string | null;
  httpUrl: string | null;
  port: number;
}
