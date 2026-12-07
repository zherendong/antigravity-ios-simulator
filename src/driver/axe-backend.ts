import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import type {
  AxNode,
  BackendCapabilities,
  DeviceInfo,
  FramePayload,
  HardwareButton,
  Orientation,
} from '../shared/types.js';
import type { FrameStreamHandle } from './backend.js';
import { LengthPrefixedFrameParser } from './axe-framing.js';
import { AxeSessionPool, formatAxeError } from './axe-session.js';
import { SimctlBackend } from './simctl-backend.js';

const NAMED_KEY_TO_HID: Record<string, number> = {
  enter: 40,
  return: 40,
  escape: 41,
  esc: 41,
  backspace: 42,
  tab: 43,
  space: 44,
  delete: 76,
  arrowright: 79,
  right: 79,
  arrowleft: 80,
  left: 80,
  arrowdown: 81,
  down: 81,
  arrowup: 82,
  up: 82,
};

export function resolveAxeHidKeyCode(key: string): number {
  const trimmed = key.trim();
  if (/^\d+$/.test(trimmed)) {
    const code = Number(trimmed);
    if (code >= 0 && code <= 255) return code;
  }
  const mapped = NAMED_KEY_TO_HID[trimmed.toLowerCase()];
  if (mapped !== undefined) return mapped;
  throw new Error(
    `Unsupported key "${key}" for AXe. Supported names: Enter, Return, Backspace, Tab, Escape, Space, Delete, ArrowUp/Down/Left/Right, or an integer HID usage code (0-255).`,
  );
}

function shellSingleQuote(text: string): string {
  return `'${text.replace(/'/g, "'\\''")}'`;
}

export function buildAxeTypeCommands(text: string): string[] {
  const normalized = text.replace(/\r\n/g, '\n');
  for (let i = 0; i < normalized.length; i++) {
    const code = normalized.charCodeAt(i);
    if (code < 0x20 && code !== 0x0a && code !== 0x09) {
      throw new Error(`Unsupported control character (0x${code.toString(16)}) in AXe text input.`);
    }
  }

  const commands: string[] = [];
  let segment = '';
  const flush = () => {
    if (segment.length > 0) {
      commands.push(`type -- ${shellSingleQuote(segment)}`);
      segment = '';
    }
  };

  for (const ch of normalized) {
    if (ch === '\n') {
      flush();
      commands.push('key 40');
    } else if (ch === '\t') {
      flush();
      commands.push('key 43');
    } else {
      segment += ch;
    }
  }
  flush();
  return commands;
}

/** Filters benign AXe `stream-video` stderr progress/FPS status lines from real errors. */
export function isBenignAxeStreamStderr(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return true;
  if (/\b(error|failed|fatal|exception|denied|unable)\b/i.test(trimmed)) return false;
  return /\b(fps|frames?|captured|streaming|starting|started|connected|format|resolution|bitrate)\b/i.test(trimmed);
}

function normalizeAxeNode(raw: any): AxNode {
  const frame = raw?.frame ?? raw?.AXFrame ?? { x: 0, y: 0, width: 0, height: 0 };
  const childrenRaw = Array.isArray(raw?.children) ? raw.children : [];
  return {
    type: String(raw?.type || raw?.role || raw?.AXRole || 'Other'),
    label: raw?.AXLabel ?? raw?.label ?? raw?.title ?? undefined,
    identifier: raw?.AXUniqueId ?? raw?.identifier ?? raw?.AXIdentifier ?? undefined,
    value: raw?.AXValue != null ? String(raw.AXValue) : raw?.value != null ? String(raw.value) : undefined,
    enabled: raw?.enabled !== undefined ? Boolean(raw.enabled) : true,
    hidden: Boolean(raw?.hidden),
    traits: Array.isArray(raw?.traits) ? raw.traits.map(String) : undefined,
    frame: {
      x: Number(frame.x ?? 0),
      y: Number(frame.y ?? 0),
      width: Number(frame.width ?? 0),
      height: Number(frame.height ?? 0),
    },
    children: childrenRaw.map(normalizeAxeNode),
  };
}

export function extractAxeUiTree(response: unknown): AxNode {
  if (response && typeof response === 'object') {
    const obj = response as Record<string, any>;
    if (obj.success === false || obj.error) {
      throw new Error(formatAxeError(obj));
    }
    const payload =
      obj.data && typeof obj.data === 'object' && 'result' in obj.data
        ? obj.data.result
        : 'result' in obj
          ? obj.result
          : obj.data ?? obj;

    if (typeof payload === 'string') {
      return extractAxeUiTree(JSON.parse(payload));
    }
    if (Array.isArray(payload)) {
      if (payload.length === 1) return normalizeAxeNode(payload[0]);
      // Semantic label ensures maxDepth=0 honors root-only traversal on multi-root replies
      return {
        type: 'Application',
        label: 'SimulatorScreen',
        frame: { x: 0, y: 0, width: 0, height: 0 },
        children: payload.map(normalizeAxeNode),
      };
    }
    return normalizeAxeNode(payload);
  }
  if (Array.isArray(response) && response.length > 0) {
    return normalizeAxeNode(response[0]);
  }
  throw new Error('Unexpected empty AXe describe-ui response');
}

/** The contact token from `touch --down --input-mode selected` (only token-safe characters are accepted). */
export function extractTouchContact(response: unknown): string | null {
  const obj = response as Record<string, any> | null;
  const token = obj?.data?.result?.token ?? obj?.result?.token;
  return typeof token === 'string' && /^[A-Za-z0-9-]{1,128}$/.test(token) ? token : null;
}

/** The screen a selected-mode touch landed on; passing it back makes the next finger-down skip a lookup. */
export function extractTouchScreen(response: unknown): { id: number; uuid: string } | null {
  const obj = response as Record<string, any> | null;
  const screen = obj?.data?.result?.screen ?? obj?.data?.result?.context ?? obj?.result?.screen;
  const id = Number(screen?.id ?? screen?.screenID);
  const uuid = screen?.uuid ?? screen?.screenUUID;
  return Number.isInteger(id) && typeof uuid === 'string' && /^[A-Fa-f0-9-]{36}$/.test(uuid) ? { id, uuid } : null;
}

export class AxeBackend extends SimctlBackend {
  override readonly capabilities: BackendCapabilities = {
    kind: 'axe',
    label: 'Interactive (AXe)',
    liveStream: true,
    interactiveInput: true,
    accessibilityTree: true,
    rotation: true,
    logs: true,
    lifecycle: true,
  };

  private readonly pool: AxeSessionPool;
  private readonly streamStops = new Set<() => void>();
  private readonly confirmedOrientations = new Map<string, Orientation>();
  /** Portrait-normalized logical size read from the accessibility root, which is the point space AXe taps use. */
  private readonly measuredScreens = new Map<string, { width: number; height: number }>();
  private readonly lastMeasureAttempt = new Map<string, number>();
  private readonly touchScreens = new Map<string, { id: number; uuid: string }>();

  constructor(private readonly axeBin: string) {
    super();
    this.pool = new AxeSessionPool(axeBin);
  }

  override async listDevices(): Promise<DeviceInfo[]> {
    const devices = await super.listDevices();
    // The model table in inferScreenPoints is only a fallback: measure each booted simulator once so
    // unknown models and foldables get their real size. A failed attempt waits 60 s before retrying. The normal
    // command timeout is used on purpose: a shorter one could expire while `axe serve` is still starting and
    // restart the session.
    for (const d of devices) {
      if (d.state !== 'Booted' || this.measuredScreens.has(d.udid)) continue;
      if (Date.now() - (this.lastMeasureAttempt.get(d.udid) ?? 0) < 60_000) continue;
      this.lastMeasureAttempt.set(d.udid, Date.now());
      try {
        await this.readUiTree(d.udid);
      } catch {}
    }
    return devices.map((d) => {
      const measured = this.measuredScreens.get(d.udid);
      return {
        ...d,
        orientation: this.confirmedOrientations.get(d.udid) ?? d.orientation,
        screenPoints: measured ? { ...d.screenPoints, ...measured } : d.screenPoints,
      };
    });
  }

  async measureScreen(udid: string): Promise<void> {
    await this.describeUi(udid);
  }

  private async measureLiveOrientation(udid: string): Promise<Orientation | null> {
    try {
      const root = await this.describeUi(udid);
      if (root.frame.width > 0 && root.frame.height > 0) {
        const obs: Orientation = root.frame.width > root.frame.height ? 'landscape' : 'portrait';
        this.confirmedOrientations.set(udid, obs);
        return obs;
      }
    } catch {}
    return null;
  }

  private extractOrientationFromReceipt(receipt: unknown): Orientation | null {
    if (!receipt || typeof receipt !== 'object') return null;
    const obj = receipt as Record<string, any>;
    const res = obj.data?.result ?? obj.result ?? obj;
    const activeScreen = res?.activeScreen;
    if (activeScreen && typeof activeScreen === 'object') {
      const w = Number(activeScreen.width ?? 0);
      const h = Number(activeScreen.height ?? 0);
      if (w > 0 && h > 0) return w > h ? 'landscape' : 'portrait';
      const orient = String(activeScreen.orientation ?? '').toLowerCase();
      if (orient.includes('landscape')) return 'landscape';
      if (orient.includes('portrait')) return 'portrait';
    }
    const rawOrient = String(res?.orientation ?? '').toLowerCase();
    if (rawOrient.includes('landscape')) return 'landscape';
    if (rawOrient.includes('portrait')) return 'portrait';
    return null;
  }

  override async setOrientation(udid: string, orientation: Orientation): Promise<void> {
    const current = (await this.measureLiveOrientation(udid)) ?? this.confirmedOrientations.get(udid) ?? null;
    if (current === orientation) return;

    const dir = orientation === 'landscape' ? 'left' : 'right';
    const receipt = await this.pool.send(udid, `rotate ${dir}`);

    const observed =
      (await this.measureLiveOrientation(udid)) ?? this.extractOrientationFromReceipt(receipt);
    if (!observed) {
      throw new Error(
        `Could not verify that simulator rotated to ${orientation} (no live screen bounds or rotation receipt).`,
      );
    }
    if (observed !== orientation) {
      throw new Error(
        `Simulator did not rotate to ${orientation} (still ${observed}). The active app or simulator model may not support programmatic rotation.`,
      );
    }
    this.confirmedOrientations.set(udid, observed);
  }

  override startFrameStream(
    udid: string,
    onFrame: (frame: FramePayload) => void,
    onError: (err: Error) => void,
  ): FrameStreamHandle {
    let stopped = false;
    let seq = 0;
    let fallbackHandle: FrameStreamHandle | null = null;
    let stderrBuf = '';
    const stderrDecoder = new StringDecoder('utf8');

    const child = spawn(
      this.axeBin,
      ['stream-video', '--udid', udid, '--fps', '30', '--quality', '65', '--scale', '0.5', '--format', 'raw'],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );

    const startFallback = (reason: string) => {
      if (stopped || fallbackHandle) return;
      onError(new Error(`${reason}; falling back to simctl screenshot stream.`));
      fallbackHandle = super.startFrameStream(udid, onFrame, onError);
    };

    const parser = new LengthPrefixedFrameParser((jpeg) => {
      if (stopped) return;
      seq++;
      onFrame({ seq, mimeType: 'image/jpeg', width: 0, height: 0, data: jpeg });
    });

    child.on('error', (err) => {
      startFallback(`axe stream-video spawn failed (${err.message})`);
    });

    child.stdout.on('data', (chunk: Buffer) => {
      try {
        parser.push(chunk);
      } catch (err: any) {
        onError(err instanceof Error ? err : new Error(String(err)));
        parser.reset();
      }
    });

    // Buffer complete stderr lines before classifying progress vs errors
    child.stderr.on('data', (chunk: Buffer) => {
      if (stopped) return;
      stderrBuf += stderrDecoder.write(chunk);
      const lines = stderrBuf.split('\n');
      stderrBuf = lines.pop() ?? '';
      for (const line of lines) {
        if (!isBenignAxeStreamStderr(line)) {
          onError(new Error(`axe stream-video: ${line.trim()}`));
        }
      }
    });

    child.on('exit', (code, signal) => {
      const tail = (stderrBuf + stderrDecoder.end()).trim();
      stderrBuf = '';
      if (!stopped && tail && !isBenignAxeStreamStderr(tail)) {
        onError(new Error(`axe stream-video: ${tail}`));
      }
      if (!stopped) {
        startFallback(`axe stream-video stopped unexpectedly (code=${code ?? 'null'}, signal=${signal ?? 'none'})`);
      }
    });

    const stop = () => {
      stopped = true;
      try { child.kill('SIGTERM'); } catch {}
      if (fallbackHandle) {
        fallbackHandle.stop();
        fallbackHandle = null;
      }
      this.streamStops.delete(stop);
    };
    this.streamStops.add(stop);
    return { stop };
  }

  // Live touch through `axe serve`: with --input-mode selected, a down returns a contact token; repeating
  // --down with that token moves the finger and --up lifts it. Measured on Xcode 27: moves ~17-45 ms,
  // lifts ~30-50 ms, finger-down ~300 ms when the screen is named (otherwise 0.3-1.2 s).
  async touchDown(udid: string, x: number, y: number): Promise<string> {
    const base = `touch -x ${Math.round(x)} -y ${Math.round(y)} --down --input-mode selected`;
    const screen = this.touchScreens.get(udid);
    let res: unknown;
    try {
      res = await this.pool.send(udid, screen ? `${base} --screen-id ${screen.id} --screen-uuid ${screen.uuid}` : base);
    } catch (err) {
      if (!screen) throw err;
      this.touchScreens.delete(udid);  // the screen changed (e.g. a foldable): look it up again
      res = await this.pool.send(udid, base);
    }
    const contact = extractTouchContact(res);
    if (!contact) throw new Error('AXe did not return a touch contact token');
    const seen = extractTouchScreen(res);
    if (seen) this.touchScreens.set(udid, seen);
    return contact;
  }

  async touchMove(udid: string, contact: string, x: number, y: number): Promise<void> {
    await this.pool.send(
      udid,
      `touch -x ${Math.round(x)} -y ${Math.round(y)} --down --contact-token ${contact} --input-mode selected`,
    );
  }

  async touchUp(udid: string, contact: string, x: number, y: number): Promise<void> {
    await this.pool.send(
      udid,
      `touch -x ${Math.round(x)} -y ${Math.round(y)} --up --contact-token ${contact} --input-mode selected`,
    );
  }

  override async tap(udid: string, x: number, y: number): Promise<void> {
    await this.pool.send(udid, `tap -x ${Math.round(x)} -y ${Math.round(y)}`);
  }

  override async swipe(
    udid: string,
    fromX: number,
    fromY: number,
    toX: number,
    toY: number,
    durationMs = 250,
  ): Promise<void> {
    const durSec = Math.min(10, Math.max(0.035, durationMs / 1000)).toFixed(3);
    await this.pool.send(
      udid,
      `swipe --start-x ${Math.round(fromX)} --start-y ${Math.round(fromY)} --end-x ${Math.round(toX)} --end-y ${Math.round(toY)} --duration ${durSec}`,
    );
  }

  override async typeText(udid: string, text: string): Promise<void> {
    const cmds = buildAxeTypeCommands(text);
    for (const cmd of cmds) {
      await this.pool.send(udid, cmd);
    }
  }

  override async pressKey(udid: string, key: string): Promise<void> {
    const hidCode = resolveAxeHidKeyCode(key);
    await this.pool.send(udid, `key ${hidCode}`);
  }

  override async pressButton(udid: string, button: HardwareButton): Promise<void> {
    const allowed: Record<HardwareButton, string> = {
      home: 'home',
      lock: 'lock',
      siri: 'siri',
    };
    const mapped = allowed[button];
    if (!mapped) {
      throw new Error(`Unsupported hardware button "${button}" for AXe (supported: home, lock, siri).`);
    }
    await this.pool.send(udid, `button ${mapped}`);
  }

  override async describeUi(udid: string): Promise<AxNode> {
    return this.readUiTree(udid);
  }

  /** Reads the accessibility tree and records orientation and screen size from its root. */
  private async readUiTree(udid: string, timeoutMs?: number): Promise<AxNode> {
    const res = await this.pool.send(udid, 'describe-ui', timeoutMs);
    const tree = extractAxeUiTree(res);
    const { x, y, width, height } = tree.frame;
    if (width > 0 && height > 0) {
      this.confirmedOrientations.set(udid, width > height ? 'landscape' : 'portrait');
      // The application root covers the whole screen; ignore anything not anchored at the origin.
      if (x === 0 && y === 0) {
        this.measuredScreens.set(udid, { width: Math.min(width, height), height: Math.max(width, height) });
      }
    }
    return tree;
  }

  override async shutdown(udid: string): Promise<void> {
    this.pool.closeDevice(udid);
    this.confirmedOrientations.delete(udid);
    this.measuredScreens.delete(udid);
    this.lastMeasureAttempt.delete(udid);
    this.touchScreens.delete(udid);
    await super.shutdown(udid);
  }

  override dispose(): void {
    for (const stop of [...this.streamStops]) stop();
    this.pool.dispose();
    super.dispose();
  }
}
