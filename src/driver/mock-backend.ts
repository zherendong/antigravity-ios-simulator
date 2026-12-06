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
} from '../shared/types.js';
import type { FrameStreamHandle, LogStreamHandle, SimulatorBackend } from './backend.js';

interface MockButton {
  id: string;
  label: string;
  x: number;
  y: number;
  w: number;
  h: number;
  color: [number, number, number];
}

const DEMO_UDID = 'MOCK-IPHONE-16-PRO-0001';

/**
 * Interactive zero-Xcode Demo/CI backend.
 * Renders a crisp 24-bit BMP iPhone UI with real interactive buttons, dark/light themes,
 * tap ripples, 1:1 matching accessibility tree, and live simulated console logs.
 */
export class MockBackend implements SimulatorBackend {
  readonly capabilities: BackendCapabilities = {
    kind: 'mock',
    label: 'Demo Mode (Mock iPhone)',
    liveStream: true,
    interactiveInput: true,
    accessibilityTree: true,
    logs: true,
    lifecycle: true,
  };

  private device: DeviceInfo = {
    udid: DEMO_UDID,
    name: 'iPhone 16 Pro (Demo)',
    runtime: 'iOS 18.4 (Mock)',
    state: 'Booted',
    screenPoints: { width: 393, height: 852, scale: 3 },
    orientation: 'portrait',
    appearance: 'dark',
  };

  private counter = 0;
  private typedText = 'Hello Antigravity';
  private activeScreen: 'home' | 'settings' = 'home';
  private lastTap: { x: number; y: number; at: number } | null = null;
  private statusTime = '9:41';
  private logs: LogEntry[] = [];
  private logListeners = new Set<(e: LogEntry) => void>();
  private streamTimers = new Set<NodeJS.Timeout>();

  constructor() {
    this.emitLog('info', 'SpringBoard', 'Demo iPhone 16 Pro booted (zero-Xcode preview mode)');
    this.emitLog('default', 'DemoApp', 'Launched com.example.demoapp (393x852 pt)');
  }

  private emitLog(level: LogEntry['level'], proc: string, message: string): void {
    const entry: LogEntry = {
      ts: new Date().toISOString().slice(11, 23),
      level,
      process: proc,
      message,
    };
    this.logs.push(entry);
    if (this.logs.length > 300) this.logs.splice(0, this.logs.length - 300);
    for (const cb of this.logListeners) cb(entry);
  }

  private getButtons(): MockButton[] {
    if (this.activeScreen === 'settings') {
      return [
        { id: 'back_home_btn', label: 'Back to Home', x: 24, y: 120, w: 160, h: 46, color: [59, 130, 246] },
        { id: 'toggle_theme_btn', label: 'Toggle Appearance', x: 24, y: 210, w: 345, h: 54, color: [16, 185, 129] },
      ];
    }
    return [
      { id: 'increment_btn', label: `Increment Counter (${this.counter})`, x: 24, y: 310, w: 345, h: 56, color: [37, 99, 235] },
      { id: 'toggle_theme_btn', label: 'Toggle Dark / Light', x: 24, y: 386, w: 345, h: 52, color: [14, 165, 233] },
      { id: 'reset_btn', label: 'Reset Counter', x: 24, y: 458, w: 164, h: 48, color: [239, 68, 68] },
      { id: 'open_settings_btn', label: 'Open Settings', x: 205, y: 458, w: 164, h: 48, color: [99, 102, 241] },
    ];
  }

  private renderBmp(seq: number): FramePayload {
    // Render at 1/2 logical scale (196x426 portrait or 426x196 landscape, width divisible by 4)
    const isLandscape = this.device.orientation === 'landscape';
    const w = isLandscape ? 428 : 196;
    const h = isLandscape ? 196 : 426;
    const scaleX = w / (isLandscape ? this.device.screenPoints.height : this.device.screenPoints.width);
    const scaleY = h / (isLandscape ? this.device.screenPoints.width : this.device.screenPoints.height);

    const rowBytes = w * 3; // w is divisible by 4 -> rowBytes divisible by 4
    const pixelBytes = rowBytes * h;
    const bmpSize = 54 + pixelBytes;
    const buf = Buffer.allocUnsafe(bmpSize);

    buf.write('BM', 0, 2, 'ascii');
    buf.writeUInt32LE(bmpSize, 2);
    buf.writeUInt32LE(0, 6);
    buf.writeUInt32LE(54, 10);
    buf.writeUInt32LE(40, 14);
    buf.writeInt32LE(w, 18);
    buf.writeInt32LE(-h, 22);
    buf.writeUInt16LE(1, 26);
    buf.writeUInt16LE(24, 28);
    buf.writeUInt32LE(0, 30);
    buf.writeUInt32LE(pixelBytes, 34);
    buf.writeInt32LE(2835, 38);
    buf.writeInt32LE(2835, 42);
    buf.writeUInt32LE(0, 46);
    buf.writeUInt32LE(0, 50);

    const isDark = this.device.appearance !== 'light';
    const bg: [number, number, number] = isDark ? [15, 23, 42] : [248, 250, 252];
    const cardBg: [number, number, number] = isDark ? [30, 41, 59] : [226, 232, 240];
    const accent: [number, number, number] = [56, 189, 248];

    // Fill background
    let off = 54;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        buf[off++] = bg[2];
        buf[off++] = bg[1];
        buf[off++] = bg[0];
      }
    }

    const fillRect = (rx: number, ry: number, rw: number, rh: number, rgb: [number, number, number]) => {
      const x0 = Math.max(0, Math.floor(rx * scaleX));
      const y0 = Math.max(0, Math.floor(ry * scaleY));
      const x1 = Math.min(w, Math.ceil((rx + rw) * scaleX));
      const y1 = Math.min(h, Math.ceil((ry + rh) * scaleY));
      for (let y = y0; y < y1; y++) {
        let p = 54 + y * rowBytes + x0 * 3;
        for (let x = x0; x < x1; x++) {
          buf[p++] = rgb[2];
          buf[p++] = rgb[1];
          buf[p++] = rgb[0];
        }
      }
    };

    // Dynamic Island
    fillRect(134, 14, 125, 32, [2, 6, 23]);

    // Header card
    fillRect(24, 80, 345, 190, cardBg);
    // Live pulse bar inside header card (shows smooth 30fps motion)
    const barW = 60 + Math.round((this.counter % 10) * 24);
    const scanX = 40 + ((seq * 6) % 270);
    fillRect(40, 120, Math.min(310, barW), 16, accent);
    fillRect(scanX, 156, 36, 10, [16, 185, 129]);

    // Counter visual blocks
    const blocks = Math.min(12, Math.max(1, this.counter));
    for (let i = 0; i < blocks; i++) {
      fillRect(40 + i * 25, 192, 18, 42, [99, 102, 241]);
    }

    // Buttons
    for (const btn of this.getButtons()) {
      fillRect(btn.x, btn.y, btn.w, btn.h, btn.color);
      // Inner subtle highlight bar representing text label
      fillRect(btn.x + 20, btn.y + Math.floor(btn.h / 2) - 4, Math.min(btn.w - 40, 140), 8, [255, 255, 255]);
    }

    // Text field preview
    fillRect(24, 540, 345, 52, cardBg);
    fillRect(38, 560, Math.min(300, Math.max(24, this.typedText.length * 10)), 10, isDark ? [203, 213, 225] : [51, 65, 85]);

    // Home indicator
    fillRect(130, 830, 134, 6, isDark ? [148, 163, 184] : [71, 85, 105]);

    // Tap ripple feedback (visible for 450ms)
    if (this.lastTap && Date.now() - this.lastTap.at < 450) {
      const r = 14 + Math.round(((Date.now() - this.lastTap.at) / 450) * 20);
      fillRect(this.lastTap.x - r, this.lastTap.y - r, r * 2, r * 2, [250, 204, 21]);
    }

    return { seq, mimeType: 'image/bmp', width: w, height: h, data: buf };
  }

  async listDevices(): Promise<DeviceInfo[]> {
    return [{ ...this.device }];
  }

  async boot(_udid: string): Promise<DeviceInfo> {
    this.device.state = 'Booted';
    this.emitLog('info', 'SpringBoard', 'Demo simulator booted');
    return { ...this.device };
  }

  async shutdown(_udid: string): Promise<void> {
    this.device.state = 'Shutdown';
    this.emitLog('info', 'SpringBoard', 'Demo simulator shut down');
  }

  async install(_udid: string, appPath: string): Promise<void> {
    this.emitLog('info', 'installd', `Installed mock app bundle: ${appPath}`);
  }

  async launch(_udid: string, bundleId: string): Promise<{ pid?: number }> {
    this.device.state = 'Booted';
    this.emitLog('info', 'DemoApp', `Launched ${bundleId}`);
    return { pid: 4242 };
  }

  async terminate(_udid: string, bundleId: string): Promise<void> {
    this.emitLog('info', 'DemoApp', `Terminated ${bundleId}`);
  }

  async openUrl(_udid: string, url: string): Promise<void> {
    this.emitLog('info', 'MobileSafari', `Opened URL: ${url}`);
  }

  async setAppearance(_udid: string, appearance: Appearance): Promise<void> {
    this.device.appearance = appearance;
    this.emitLog('info', 'SpringBoard', `Switched appearance to ${appearance}`);
  }

  async setStatusBar(_udid: string, options: StatusBarOptions): Promise<void> {
    this.statusTime = options.clear ? '9:41' : options.time ?? this.statusTime;
    this.emitLog('info', 'StatusBar', `Updated status bar (time=${this.statusTime})`);
  }

  async setLocation(_udid: string, lat: number, lon: number): Promise<void> {
    this.emitLog('info', 'locationd', `Simulated GPS set to ${lat.toFixed(4)}, ${lon.toFixed(4)}`);
  }

  async setOrientation(_udid: string, orientation: Orientation): Promise<void> {
    this.device.orientation = orientation;
    this.emitLog('info', 'SpringBoard', `Rotated device to ${orientation}`);
  }

  async screenshot(_udid: string): Promise<FramePayload> {
    return this.renderBmp(Date.now() % 1000);
  }

  startFrameStream(
    _udid: string,
    onFrame: (frame: FramePayload) => void,
    _onError: (err: Error) => void,
  ): FrameStreamHandle {
    let seq = 0;
    const timer = setInterval(() => {
      seq++;
      onFrame(this.renderBmp(seq));
    }, 33); // ~30 fps smooth preview
    this.streamTimers.add(timer);
    return {
      stop: () => {
        clearInterval(timer);
        this.streamTimers.delete(timer);
      },
    };
  }

  async tap(_udid: string, x: number, y: number): Promise<void> {
    this.lastTap = { x, y, at: Date.now() };
    const hit = this.getButtons().find(
      (b) => x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h,
    );
    if (!hit) {
      this.emitLog('debug', 'DemoApp', `Tap at (${Math.round(x)}, ${Math.round(y)})`);
      return;
    }
    if (hit.id === 'increment_btn') {
      this.counter++;
      this.emitLog('info', 'DemoApp', `Counter incremented -> ${this.counter}`);
    } else if (hit.id === 'reset_btn') {
      this.counter = 0;
      this.emitLog('info', 'DemoApp', 'Counter reset -> 0');
    } else if (hit.id === 'toggle_theme_btn') {
      this.device.appearance = this.device.appearance === 'dark' ? 'light' : 'dark';
      this.emitLog('info', 'DemoApp', `Appearance toggled -> ${this.device.appearance}`);
    } else if (hit.id === 'open_settings_btn') {
      this.activeScreen = 'settings';
      this.emitLog('info', 'DemoApp', 'Navigated to Settings screen');
    } else if (hit.id === 'back_home_btn') {
      this.activeScreen = 'home';
      this.emitLog('info', 'DemoApp', 'Navigated back to Home screen');
    }
  }

  async swipe(_udid: string, fromX: number, fromY: number, toX: number, toY: number): Promise<void> {
    this.lastTap = { x: toX, y: toY, at: Date.now() };
    this.emitLog(
      'debug',
      'DemoApp',
      `Swipe (${Math.round(fromX)},${Math.round(fromY)}) -> (${Math.round(toX)},${Math.round(toY)})`,
    );
  }

  async typeText(_udid: string, text: string): Promise<void> {
    this.typedText = (this.typedText + text).slice(-32);
    this.emitLog('info', 'DemoApp', `Typed text -> "${this.typedText}"`);
  }

  async pressKey(_udid: string, key: string): Promise<void> {
    if (key === 'Backspace') this.typedText = this.typedText.slice(0, -1);
    this.emitLog('debug', 'DemoApp', `Key pressed: ${key}`);
  }

  async pressButton(_udid: string, button: HardwareButton): Promise<void> {
    if (button === 'home') this.activeScreen = 'home';
    this.emitLog('info', 'SpringBoard', `Hardware button pressed: ${button}`);
  }

  async describeUi(_udid: string): Promise<AxNode> {
    const buttons = this.getButtons();
    return {
      type: 'Application',
      label: 'DemoApp',
      identifier: 'com.example.demoapp',
      frame: { x: 0, y: 0, width: 393, height: 852 },
      children: [
        {
          type: 'StaticText',
          identifier: 'status_time',
          label: this.statusTime,
          frame: { x: 24, y: 16, width: 54, height: 20 },
        },
        {
          type: 'Group',
          identifier: 'hero_card',
          label: `Demo Status (${this.activeScreen})`,
          value: `counter=${this.counter}, theme=${this.device.appearance}`,
          frame: { x: 24, y: 80, width: 345, height: 190 },
        },
        ...buttons.map<AxNode>((b) => ({
          type: 'Button',
          identifier: b.id,
          label: b.label,
          traits: ['button'],
          enabled: true,
          frame: { x: b.x, y: b.y, width: b.w, height: b.h },
        })),
        {
          type: 'TextField',
          identifier: 'message_input',
          label: 'Message Input',
          value: this.typedText,
          enabled: true,
          frame: { x: 24, y: 540, width: 345, height: 52 },
        },
      ],
    };
  }

  getRecentLogs(
    _udid: string,
    options: { sinceSeconds?: number; processFilter?: string; limit?: number } = {},
  ): LogEntry[] {
    let entries = this.logs;
    if (options.processFilter) {
      const needle = options.processFilter.toLowerCase();
      entries = entries.filter(
        (e) => e.process.toLowerCase().includes(needle) || e.message.toLowerCase().includes(needle),
      );
    }
    return entries.slice(-(options.limit ?? 100));
  }

  startLogStream(_udid: string, onEntry: (entry: LogEntry) => void): LogStreamHandle {
    this.logListeners.add(onEntry);
    return {
      stop: () => {
        this.logListeners.delete(onEntry);
      },
    };
  }

  dispose(): void {
    for (const t of this.streamTimers) clearInterval(t);
    this.streamTimers.clear();
    this.logListeners.clear();
  }
}
