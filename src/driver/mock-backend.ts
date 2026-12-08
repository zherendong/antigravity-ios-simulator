import type {
  Appearance,
  AxNode,
  BackendCapabilities,
  DeviceInfo,
  FramePayload,
  HardwareButton,
  LogEntry,
  Orientation,
  Rect,
  StatusBarOptions,
} from '../shared/types.js';
import type { FrameStreamHandle, LogStreamHandle, SimulatorBackend } from './backend.js';

interface MockButton {
  id: string;
  label: string;
  frame: Rect;
  color: [number, number, number];
}

interface MockLayout {
  viewport: { width: number; height: number };
  island: Rect;
  statusTime: Rect;
  heroCard: Rect;
  textField: Rect;
  homeIndicator: Rect;
  buttons: MockButton[];
}

const DEMO_UDID = 'MOCK-IPHONE-16-PRO-0001';

/**
 * Interactive zero-Xcode Demo/CI backend.
 * Shares a single orientation-aware layout between BMP rendering, tap hit-testing,
 * and accessibility tree reporting in both portrait (393x852) and landscape (852x393).
 */
export class MockBackend implements SimulatorBackend {
  readonly capabilities: BackendCapabilities = {
    kind: 'mock',
    label: 'Demo Mode (Mock iPhone)',
    liveStream: true,
    interactiveInput: true,
    accessibilityTree: true,
    rotation: true,
    logs: true,
    lifecycle: true,
  };

  private device: DeviceInfo = {
    udid: DEMO_UDID,
    name: 'iPhone 16 Pro (Demo)',
    deviceTypeIdentifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-16-Pro',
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
      source: proc === 'DemoApp' ? 'app' : 'system',  // the demo's "installed app"
    };
    this.logs.push(entry);
    if (this.logs.length > 300) this.logs.splice(0, this.logs.length - 300);
    for (const cb of this.logListeners) cb(entry);
  }

  private getLayout(): MockLayout {
    const isLandscape = this.device.orientation === 'landscape';
    if (!isLandscape) {
      const buttons: MockButton[] =
        this.activeScreen === 'settings'
          ? [
              { id: 'back_home_btn', label: 'Back to Home', frame: { x: 24, y: 120, width: 160, height: 46 }, color: [59, 130, 246] },
              { id: 'toggle_theme_btn', label: 'Toggle Appearance', frame: { x: 24, y: 210, width: 345, height: 54 }, color: [16, 185, 129] },
            ]
          : [
              { id: 'increment_btn', label: `Increment Counter (${this.counter})`, frame: { x: 24, y: 310, width: 345, height: 56 }, color: [37, 99, 235] },
              { id: 'toggle_theme_btn', label: 'Toggle Dark / Light', frame: { x: 24, y: 386, width: 345, height: 52 }, color: [14, 165, 233] },
              { id: 'reset_btn', label: 'Reset Counter', frame: { x: 24, y: 458, width: 164, height: 48 }, color: [239, 68, 68] },
              { id: 'open_settings_btn', label: 'Open Settings', frame: { x: 205, y: 458, width: 164, height: 48 }, color: [99, 102, 241] },
            ];
      return {
        viewport: { width: 393, height: 852 },
        island: { x: 134, y: 14, width: 125, height: 32 },
        statusTime: { x: 24, y: 16, width: 54, height: 20 },
        heroCard: { x: 24, y: 80, width: 345, height: 190 },
        textField: { x: 24, y: 540, width: 345, height: 52 },
        homeIndicator: { x: 130, y: 830, width: 134, height: 6 },
        buttons,
      };
    }

    // Landscape (852x393): two-column layout so every element is reachable and visible
    const buttons: MockButton[] =
      this.activeScreen === 'settings'
        ? [
            { id: 'back_home_btn', label: 'Back to Home', frame: { x: 444, y: 72, width: 368, height: 56 }, color: [59, 130, 246] },
            { id: 'toggle_theme_btn', label: 'Toggle Appearance', frame: { x: 444, y: 148, width: 368, height: 56 }, color: [16, 185, 129] },
          ]
        : [
            { id: 'increment_btn', label: `Increment Counter (${this.counter})`, frame: { x: 444, y: 64, width: 368, height: 58 }, color: [37, 99, 235] },
            { id: 'toggle_theme_btn', label: 'Toggle Dark / Light', frame: { x: 444, y: 138, width: 368, height: 54 }, color: [14, 165, 233] },
            { id: 'reset_btn', label: 'Reset Counter', frame: { x: 444, y: 208, width: 176, height: 54 }, color: [239, 68, 68] },
            { id: 'open_settings_btn', label: 'Open Settings', frame: { x: 636, y: 208, width: 176, height: 54 }, color: [99, 102, 241] },
          ];
    return {
      viewport: { width: 852, height: 393 },
      island: { x: 14, y: 134, width: 32, height: 125 },
      statusTime: { x: 60, y: 18, width: 54, height: 20 },
      heroCard: { x: 60, y: 64, width: 360, height: 198 },
      textField: { x: 60, y: 282, width: 752, height: 52 },
      homeIndicator: { x: 356, y: 374, width: 140, height: 6 },
      buttons,
    };
  }

  private renderBmp(seq: number): FramePayload {
    const layout = this.getLayout();
    const isLandscape = this.device.orientation === 'landscape';
    const w = isLandscape ? 428 : 196;
    const h = isLandscape ? 196 : 426;
    const scaleX = w / layout.viewport.width;
    const scaleY = h / layout.viewport.height;

    const rowBytes = w * 3;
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

    let off = 54;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        buf[off++] = bg[2];
        buf[off++] = bg[1];
        buf[off++] = bg[0];
      }
    }

    const fillRect = (r: Rect, rgb: [number, number, number]) => {
      const x0 = Math.max(0, Math.floor(r.x * scaleX));
      const y0 = Math.max(0, Math.floor(r.y * scaleY));
      const x1 = Math.min(w, Math.ceil((r.x + r.width) * scaleX));
      const y1 = Math.min(h, Math.ceil((r.y + r.height) * scaleY));
      for (let y = y0; y < y1; y++) {
        let p = 54 + y * rowBytes + x0 * 3;
        for (let x = x0; x < x1; x++) {
          buf[p++] = rgb[2];
          buf[p++] = rgb[1];
          buf[p++] = rgb[0];
        }
      }
    };

    fillRect(layout.island, [2, 6, 23]);
    fillRect(layout.heroCard, cardBg);

    const hc = layout.heroCard;
    const barW = Math.min(hc.width - 32, 60 + Math.round((this.counter % 10) * 24));
    const scanX = hc.x + 16 + ((seq * 6) % Math.max(40, hc.width - 68));
    fillRect({ x: hc.x + 16, y: hc.y + 36, width: barW, height: 16 }, accent);
    fillRect({ x: scanX, y: hc.y + 72, width: 36, height: 10 }, [16, 185, 129]);

    const blocks = Math.min(11, Math.max(1, this.counter));
    for (let i = 0; i < blocks; i++) {
      fillRect({ x: hc.x + 16 + i * 26, y: hc.y + 108, width: 18, height: 44 }, [99, 102, 241]);
    }

    for (const btn of layout.buttons) {
      fillRect(btn.frame, btn.color);
      fillRect(
        {
          x: btn.frame.x + 18,
          y: btn.frame.y + Math.floor(btn.frame.height / 2) - 4,
          width: Math.min(btn.frame.width - 36, 140),
          height: 8,
        },
        [255, 255, 255],
      );
    }

    fillRect(layout.textField, cardBg);
    fillRect(
      {
        x: layout.textField.x + 14,
        y: layout.textField.y + 20,
        width: Math.min(layout.textField.width - 28, Math.max(24, this.typedText.length * 10)),
        height: 10,
      },
      isDark ? [203, 213, 225] : [51, 65, 85],
    );

    fillRect(layout.homeIndicator, isDark ? [148, 163, 184] : [71, 85, 105]);

    if (this.lastTap && Date.now() - this.lastTap.at < 450) {
      const r = 14 + Math.round(((Date.now() - this.lastTap.at) / 450) * 20);
      fillRect({ x: this.lastTap.x - r, y: this.lastTap.y - r, width: r * 2, height: r * 2 }, [250, 204, 21]);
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
    }, 33);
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
    const layout = this.getLayout();
    const hit = layout.buttons.find(
      (b) =>
        x >= b.frame.x &&
        x <= b.frame.x + b.frame.width &&
        y >= b.frame.y &&
        y <= b.frame.y + b.frame.height,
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
    const layout = this.getLayout();
    return {
      type: 'Application',
      label: 'DemoApp',
      identifier: 'com.example.demoapp',
      frame: { x: 0, y: 0, width: layout.viewport.width, height: layout.viewport.height },
      children: [
        {
          type: 'StaticText',
          identifier: 'status_time',
          label: this.statusTime,
          frame: layout.statusTime,
        },
        {
          type: 'Group',
          identifier: 'hero_card',
          label: `Demo Status (${this.activeScreen})`,
          value: `counter=${this.counter}, theme=${this.device.appearance}`,
          frame: layout.heroCard,
        },
        ...layout.buttons.map<AxNode>((b) => ({
          type: 'Button',
          identifier: b.id,
          label: b.label,
          traits: ['button'],
          enabled: true,
          frame: b.frame,
        })),
        {
          type: 'TextField',
          identifier: 'message_input',
          label: 'Message Input',
          value: this.typedText,
          enabled: true,
          frame: layout.textField,
        },
      ],
    };
  }

  async getRecentLogs(
    _udid: string,
    options: { sinceSeconds?: number; processFilter?: string; limit?: number; includeSystem?: boolean; preferLive?: boolean } = {},
  ): Promise<LogEntry[]> {
    const limit = options.limit ?? 100;
    if (limit <= 0) return [];
    let entries = options.includeSystem ? this.logs : this.logs.filter((e) => e.source === 'app');
    if (options.processFilter) {
      const needle = options.processFilter.toLowerCase();
      entries = entries.filter(
        (e) => e.process.toLowerCase().includes(needle) || e.message.toLowerCase().includes(needle),
      );
    }
    return entries.slice(-limit);
  }

  startLogStream(_udid: string, onEntry: (entry: LogEntry) => void, options: { includeSystem?: boolean } = {}): LogStreamHandle {
    const listener = options.includeSystem ? onEntry : (entry: LogEntry) => void (entry.source === 'app' && onEntry(entry));
    this.logListeners.add(listener);
    return {
      stop: () => {
        this.logListeners.delete(listener);
      },
    };
  }

  dispose(): void {
    for (const t of this.streamTimers) clearInterval(t);
    this.streamTimers.clear();
    this.logListeners.clear();
  }
}
