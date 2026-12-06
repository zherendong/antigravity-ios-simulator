import { spawn } from 'node:child_process';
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

/** Standard USB HID Keyboard/Keypad Usage IDs expected by `axe key <keycode>`. */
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

/**
 * Converts text into safe `axe serve` commands:
 * - Uses `--` option terminator before every literal text argument so strings like `--udid` are never parsed as flags.
 * - Maps `\n` and `\t` to integer USB HID `key` commands.
 */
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
  return /\b(fps|frames?|streaming|starting|started|connected|format|resolution|bitrate)\b/i.test(trimmed);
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

/**
 * Unwraps AXe v2.2.0 `axe serve` response envelopes (`{ success, data: { result: [...] } }`),
 * legacy `{ result: [...] }`, or raw node arrays/objects into a normalized `AxNode`.
 */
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
      return {
        type: 'Application',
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

  constructor(private readonly axeBin: string) {
    super();
    this.pool = new AxeSessionPool(axeBin);
  }

  override async listDevices(): Promise<DeviceInfo[]> {
    const devices = await super.listDevices();
    return devices.map((d) => ({
      ...d,
      orientation: this.confirmedOrientations.get(d.udid) ?? d.orientation,
    }));
  }

  override async setOrientation(udid: string, orientation: Orientation): Promise<void> {
    const current = this.confirmedOrientations.get(udid) ?? 'portrait';
    if (current === orientation) return;

    const dir = orientation === 'landscape' ? 'left' : 'right';
    await this.pool.send(udid, `rotate ${dir}`);

    // Confirm resulting orientation from live UI root bounds when available
    try {
      const root = await this.describeUi(udid);
      if (root.frame.width > 0 && root.frame.height > 0) {
        const observed: Orientation = root.frame.width > root.frame.height ? 'landscape' : 'portrait';
        this.confirmedOrientations.set(udid, observed);
        return;
      }
    } catch {}
    this.confirmedOrientations.set(udid, orientation);
  }

  override startFrameStream(
    udid: string,
    onFrame: (frame: FramePayload) => void,
    onError: (err: Error) => void,
  ): FrameStreamHandle {
    let stopped = false;
    let seq = 0;
    let fallbackHandle: FrameStreamHandle | null = null;

    const child = spawn(this.axeBin, ['stream-video', '--udid', udid, '--fps', '24', '--format', 'raw'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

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

    child.stderr.on('data', (chunk: Buffer) => {
      if (stopped) return;
      const lines = chunk.toString('utf8').split('\n');
      for (const line of lines) {
        if (!isBenignAxeStreamStderr(line)) {
          onError(new Error(`axe stream-video: ${line.trim()}`));
        }
      }
    });

    child.on('exit', (code, signal) => {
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
    const res = await this.pool.send(udid, 'describe-ui');
    const tree = extractAxeUiTree(res);
    if (tree.frame.width > 0 && tree.frame.height > 0) {
      this.confirmedOrientations.set(udid, tree.frame.width > tree.frame.height ? 'landscape' : 'portrait');
    }
    return tree;
  }

  override async shutdown(udid: string): Promise<void> {
    this.pool.closeDevice(udid);
    this.confirmedOrientations.delete(udid);
    await super.shutdown(udid);
  }

  override dispose(): void {
    for (const stop of [...this.streamStops]) stop();
    this.pool.dispose();
    super.dispose();
  }
}
