import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import type {
  DeviceFamily,
  Appearance,
  AxNode,
  BackendCapabilities,
  DeviceInfo,
  FramePayload,
  HardwareButton,
  LogEntry,
  Orientation,
  ScreenPoints,
  StatusBarOptions,
} from '../shared/types.js';
import type { FrameStreamHandle, LogStreamHandle, SimulatorBackend } from './backend.js';

const execFileAsync = promisify(execFile);

/**
 * Infers logical point dimensions & scale from Apple's stable `deviceTypeIdentifier`
 * (falling back to device name only when the identifier is absent).
 */
export function inferScreenPoints(deviceTypeIdentifier?: string, fallbackName = ''): ScreenPoints {
  const key = (deviceTypeIdentifier || fallbackName)
    .toLowerCase()
    .replace(/^com\.apple\.coresimulator\.simdevicetype\./, '')
    .replace(/[-_]/g, ' ');

  if (key.includes('ipad')) {
    if (key.includes('mini')) return { width: 744, height: 1133, scale: 2 };
    if (key.includes('13 inch') || key.includes('12.9 inch')) return { width: 1024, height: 1366, scale: 2 };
    if (key.includes('11 inch')) return { width: 834, height: 1194, scale: 2 };
    return { width: 820, height: 1180, scale: 2 };
  }
  if (key.includes('air')) return { width: 420, height: 912, scale: 3 };
  if (key.includes('18e') || key.includes('17e') || key.includes('16e')) return { width: 390, height: 844, scale: 3 };
  if (key.includes('18 pro max') || key.includes('17 pro max') || key.includes('16 pro max')) {
    return { width: 440, height: 956, scale: 3 };
  }
  if (
    key.includes('18 pro') ||
    key.includes('18') ||
    key.includes('17 pro') ||
    key.includes('17') ||
    key.includes('16 pro')
  ) {
    return { width: 402, height: 874, scale: 3 };
  }
  if (
    key.includes('16 plus') ||
    key.includes('15 plus') ||
    key.includes('15 pro max') ||
    key.includes('14 pro max')
  ) {
    return { width: 430, height: 932, scale: 3 };
  }
  if (key.includes('14 pro') || key.includes('15 pro') || key.includes('15') || key.includes('16')) {
    return { width: 393, height: 852, scale: 3 };
  }
  if (key.includes('14 plus') || key.includes('13 pro max') || key.includes('12 pro max')) {
    return { width: 428, height: 926, scale: 3 };
  }
  if (key.includes('mini')) return { width: 375, height: 812, scale: 3 };
  if (key.includes('14') || key.includes('13') || key.includes('12')) return { width: 390, height: 844, scale: 3 };
  if (key.includes('se')) return { width: 375, height: 667, scale: 2 };
  return { width: 393, height: 852, scale: 3 };
}

/** iPhone or iPad from the device type identifier (or the name when it is missing); null for other devices. */
export function deviceFamily(deviceTypeIdentifier?: string, name = ''): DeviceFamily | null {
  const key = (deviceTypeIdentifier || name).toLowerCase();
  if (key.includes('iphone')) return 'iphone';
  if (key.includes('ipad')) return 'ipad';
  return null;
}

export function parseSimctlDevices(jsonText: string): DeviceInfo[] {
  const parsed = JSON.parse(jsonText) as {
    devices?: Record<
      string,
      Array<{
        udid: string;
        name: string;
        deviceTypeIdentifier?: string;
        state: string;
        isAvailable?: boolean;
      }>
    >;
  };
  const devices: DeviceInfo[] = [];
  for (const [runtimeKey, list] of Object.entries(parsed.devices ?? {})) {
    if (!runtimeKey.toLowerCase().includes('ios')) continue;
    const runtimeMatch = runtimeKey.match(/iOS-(\d+)-(\d+)(?:-(\d+))?/i);
    const runtimeLabel = runtimeMatch
      ? `iOS ${runtimeMatch[1]}.${runtimeMatch[2]}${runtimeMatch[3] ? `.${runtimeMatch[3]}` : ''}`
      : runtimeKey
          .replace(/^com\.apple\.CoreSimulator\.SimRuntime\./, '')
          .replace(/^iOS-/, 'iOS ')
          .replace(/-/g, '.');
    for (const d of list) {
      if (d.isAvailable === false) continue;
      const family = deviceFamily(d.deviceTypeIdentifier, d.name);
      if (!family) continue;
      devices.push({
        udid: d.udid,
        name: d.name,
        deviceTypeIdentifier: d.deviceTypeIdentifier,
        runtime: runtimeLabel,
        state: d.state,
        screenPoints: inferScreenPoints(d.deviceTypeIdentifier, d.name),
        orientation: 'portrait',
        family,
      });
    }
  }
  devices.sort((a, b) => {
    const aBoot = a.state === 'Booted' ? 0 : 1;
    const bBoot = b.state === 'Booted' ? 0 : 1;
    if (aBoot !== bBoot) return aBoot - bBoot;
    return b.runtime.localeCompare(a.runtime) || a.name.localeCompare(b.name);
  });
  return devices;
}

/** Apps installed on a simulator (and their extensions) run from its data/Containers/Bundle/Application folder. */
const INSTALLED_APP_PATH = '/data/Containers/Bundle/Application/';
const LOG_LEVELS: Record<string, LogEntry['level']> = { Debug: 'debug', Info: 'info', Default: 'default', Error: 'error', Fault: 'fault' };

/** Parses one line of `log stream|show --style ndjson`; anything but a log message gives null. */
export function parseLogJsonLine(line: string): LogEntry | null {
  if (!line.startsWith('{')) return null;
  let event: any;
  try {
    event = JSON.parse(line);
  } catch {
    return null;
  }
  if (event?.eventType !== 'logEvent' || typeof event.eventMessage !== 'string') return null;
  const imagePath = String(event.processImagePath ?? '');
  const subsystem = event.subsystem ? `[${event.subsystem}${event.category ? `:${event.category}` : ''}] ` : '';
  return {
    ts: String(event.timestamp ?? '').slice(0, 23),  // "2026-12-06 21:08:26.406"
    level: LOG_LEVELS[event.messageType] ?? 'default',
    process: imagePath.slice(imagePath.lastIndexOf('/') + 1) || 'unknown',
    message: `${subsystem}${event.eventMessage}`,
    source: imagePath.includes(INSTALLED_APP_PATH) ? 'app' : 'system',
  };
}

/** A log line matching a process name or message text, case-insensitively; every line without a filter. */
function logFilter(processFilter?: string): (e: LogEntry) => boolean {
  if (!processFilter) return () => true;
  const needle = processFilter.toLowerCase();
  return (e) => e.process.toLowerCase().includes(needle) || e.message.toLowerCase().includes(needle);
}

/** When a log line was written (its local time stamp), NaN when it has none. */
function logTime(e: LogEntry): number {
  return new Date(e.ts.replace(' ', 'T')).getTime();
}

/** A time as `log show --start/--end` take it: local time, to the second. */
function logDate(ms: number): string {
  const d = new Date(ms);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
}

/**
 * Parses `log ... --style ndjson` output as it arrives, keeping only the last `keep` lines that match, so a large
 * read never builds up in memory. Resolves with them once `done` settles (rejecting only when nothing was read).
 */
export async function collectLogLines(
  stream: NodeJS.ReadableStream,
  keep: number,
  matches: (e: LogEntry) => boolean,
  done: Promise<void>,
): Promise<LogEntry[]> {
  const kept: LogEntry[] = [];
  let pending = '';
  const take = (line: string) => {
    const entry = parseLogJsonLine(line);
    if (!entry || !matches(entry)) return;
    kept.push(entry);
    if (kept.length > keep * 2) kept.splice(0, kept.length - keep);
  };
  stream.on('data', (chunk: Buffer | string) => {
    pending += chunk.toString();
    const lines = pending.split('\n');
    pending = lines.pop() ?? '';
    for (const line of lines) take(line);
  });
  try {
    await done;
  } catch (err) {
    if (kept.length === 0) throw err;
  }
  if (pending) take(pending);
  return kept.slice(-keep);
}

/** Recent log lines kept per simulator: app lines separately, so iOS's own chatter does not push them out. */
interface LogRings {
  app: LogEntry[];
  all: LogEntry[];
}
const APP_RING = 500;
const ALL_RING = 1000;
/** A ring holds up to this many lines past its size before the oldest are dropped. */
const RING_SLACK = 200;

function recentFrom(rings: LogRings, includeSystem: boolean): LogEntry[] {
  if (!includeSystem) return rings.app;
  const inAll = new Set(rings.all);
  const olderAppLines = rings.app.filter((e) => !inAll.has(e) && (rings.all.length === 0 || e.ts < rings.all[0].ts));
  return [...olderAppLines, ...rings.all];
}

/**
 * simctl cannot send input or read the element tree; the plugin's native helpers do, with AXe as their fallback.
 * Reaching this driver means neither could.
 */
function helperUnavailable(what: string): Error {
  return new Error(
    `${what} is not available right now: the plugin's helper for this simulator is not ready (a simulator that has just booted takes a few more seconds; try again), and AXe, the fallback, is not installed (brew install cameroncooke/axe/axe).`,
  );
}

export class SimctlBackend implements SimulatorBackend {
  readonly capabilities: BackendCapabilities = {
    kind: 'simctl',
    label: 'Basic (simctl)',
    liveStream: true,
    interactiveInput: false,
    accessibilityTree: false,
    rotation: false,
    logs: true,
    lifecycle: true,
  };

  private readonly logsByUdid = new Map<string, LogRings>();
  private readonly liveLogStreamCounts = new Map<string, number>();
  private readonly liveLogStartedAt = new Map<string, number>();
  /** Whether a simulator's running log stream takes iOS system processes too (else installed apps only). */
  private readonly liveLogIncludesSystem = new Map<string, boolean>();
  private readonly activeStreams = new Set<() => void>();
  private readonly appearances = new Map<string, Appearance>();
  private shotSeq = 0;

  protected async runSimctl(args: string[], timeout = 20000): Promise<string> {
    const { stdout } = await execFileAsync('xcrun', ['simctl', ...args], {
      timeout,
      maxBuffer: 25 * 1024 * 1024,
      encoding: 'utf8',
    });
    return stdout;
  }

  /**
   * Captures a simulator screenshot via a unique temp file in os.tmpdir().
   * Avoids passing "-" (which simctl treats as a literal filename in cwd on Xcode 26/27)
   * and avoids stdout corruption if simctl prints diagnostic warnings.
   */
  protected async captureScreenshotFile(udid: string, type: 'png' | 'jpeg', timeout = 10000): Promise<Buffer> {
    const ext = type === 'jpeg' ? 'jpg' : 'png';
    const tmpFile = path.join(os.tmpdir(), `agy-sim-shot-${process.pid}-${++this.shotSeq}.${ext}`);
    try {
      await this.runSimctl(['io', udid, 'screenshot', `--type=${type}`, tmpFile], timeout);
      return fs.readFileSync(tmpFile);
    } finally {
      try { fs.unlinkSync(tmpFile); } catch {}
    }
  }

  async listDevices(): Promise<DeviceInfo[]> {
    const json = await this.runSimctl(['list', 'devices', 'available', '-j']);
    return parseSimctlDevices(json).map((d) => ({
      ...d,
      appearance: this.appearances.get(d.udid),
    }));
  }

  private readonly bootsInFlight = new Map<string, Promise<DeviceInfo>>();

  /** Concurrent boot requests for one simulator (repeated clicks, agent and pane together) share one boot. */
  boot(udid: string): Promise<DeviceInfo> {
    let pending = this.bootsInFlight.get(udid);
    if (!pending) {
      pending = this.bootOnce(udid).finally(() => this.bootsInFlight.delete(udid));
      this.bootsInFlight.set(udid, pending);
    }
    return pending;
  }

  private async bootOnce(udid: string): Promise<DeviceInfo> {
    try {
      await this.runSimctl(['boot', udid], 30000);
    } catch (err: any) {
      const msg = String(err?.stderr || err?.message || '');
      if (!msg.includes('current state: Booted')) {
        throw err;
      }
    }
    await this.runSimctl(['bootstatus', udid, '-b'], 60000);
    const devices = await this.listDevices();
    const found = devices.find((d) => d.udid === udid);
    if (!found) throw new Error(`Simulator ${udid} not found after boot.`);
    if (found.state !== 'Booted') {
      throw new Error(`Simulator ${found.name} (${udid}) did not reach Booted state (state=${found.state}).`);
    }
    return found;
  }

  async shutdown(udid: string): Promise<void> {
    try {
      await this.runSimctl(['shutdown', udid], 20000);
    } catch (err: any) {
      // Already off (e.g. shut down from Simulator.app or another tool): that is the requested state.
      const msg = String(err?.stderr || err?.message || '');
      if (!msg.includes('current state: Shutdown')) throw err;
    }
  }

  async install(udid: string, appPath: string): Promise<void> {
    await this.runSimctl(['install', udid, appPath], 60000);
  }

  async launch(udid: string, bundleId: string, args: string[] = []): Promise<{ pid?: number }> {
    const out = await this.runSimctl(['launch', udid, bundleId, ...args], 20000);
    const match = out.match(/:\s*(\d+)/);
    return { pid: match ? Number(match[1]) : undefined };
  }

  async terminate(udid: string, bundleId: string): Promise<void> {
    await this.runSimctl(['terminate', udid, bundleId], 15000);
  }

  async openUrl(udid: string, url: string): Promise<void> {
    await this.runSimctl(['openurl', udid, url], 15000);
  }

  async setAppearance(udid: string, appearance: Appearance): Promise<void> {
    await this.runSimctl(['ui', udid, 'appearance', appearance], 10000);
    this.appearances.set(udid, appearance);
  }

  async setStatusBar(udid: string, options: StatusBarOptions): Promise<void> {
    if (options.clear) {
      await this.runSimctl(['status_bar', udid, 'clear'], 10000);
      return;
    }
    const args = ['status_bar', udid, 'override'];
    if (options.time) args.push('--time', options.time);
    if (options.batteryLevel !== undefined) args.push('--batteryLevel', String(options.batteryLevel));
    if (options.batteryState) args.push('--batteryState', options.batteryState);
    if (options.wifiBars !== undefined) args.push('--wifiBars', String(options.wifiBars));
    if (options.cellularBars !== undefined) args.push('--cellularBars', String(options.cellularBars));
    await this.runSimctl(args, 10000);
  }

  async setLocation(udid: string, lat: number, lon: number): Promise<void> {
    await this.runSimctl(['location', udid, 'set', `${lat},${lon}`], 10000);
  }

  async setOrientation(_udid: string, _orientation: Orientation): Promise<void> {
    throw helperUnavailable('Rotation');
  }

  async screenshot(udid: string): Promise<FramePayload> {
    const data = await this.captureScreenshotFile(udid, 'png', 10000);
    return {
      seq: Date.now(),
      mimeType: 'image/png',
      width: 0,
      height: 0,
      data,
    };
  }

  startFrameStream(
    udid: string,
    onFrame: (frame: FramePayload) => void,
    onError: (err: Error) => void,
  ): FrameStreamHandle {
    let stopped = false;
    let seq = 0;

    const loop = async () => {
      while (!stopped) {
        const t0 = Date.now();
        try {
          const data = await this.captureScreenshotFile(udid, 'jpeg', 6000);
          if (stopped) break;
          seq++;
          onFrame({ seq, mimeType: 'image/jpeg', width: 0, height: 0, data });
        } catch (err: any) {
          if (stopped) break;
          onError(err instanceof Error ? err : new Error(String(err)));
          await new Promise((r) => setTimeout(r, 1000));
        }
        const elapsed = Date.now() - t0;
        const waitMs = Math.max(40, 140 - elapsed);
        if (!stopped) {
          await new Promise((r) => setTimeout(r, waitMs));
        }
      }
    };

    void loop();

    const stop = () => {
      stopped = true;
      this.activeStreams.delete(stop);
    };
    this.activeStreams.add(stop);
    return { stop };
  }

  async tap(_udid: string, _x: number, _y: number): Promise<void> {
    throw helperUnavailable('Touch input');
  }

  async swipe(
    _udid: string,
    _fromX: number,
    _fromY: number,
    _toX: number,
    _toY: number,
    _durationMs?: number,
  ): Promise<void> {
    throw helperUnavailable('Swipe input');
  }

  async typeText(_udid: string, _text: string): Promise<void> {
    throw helperUnavailable('Typing');
  }

  async pressKey(_udid: string, _key: string): Promise<void> {
    throw helperUnavailable('Key input');
  }

  async pressButton(_udid: string, _button: HardwareButton): Promise<void> {
    throw helperUnavailable('Hardware buttons');
  }

  async describeUi(_udid: string): Promise<AxNode> {
    throw helperUnavailable('Reading the element tree');
  }

  async getRecentLogs(
    udid: string,
    options: { sinceSeconds?: number; processFilter?: string; limit?: number; includeSystem?: boolean; preferLive?: boolean } = {},
  ): Promise<LogEntry[]> {
    const limit = options.limit ?? 100;
    if (limit <= 0) return [];
    const includeSystem = options.includeSystem === true;
    const secs = Math.max(5, Math.min(300, Math.round(options.sinceSeconds ?? 60)));
    const windowStart = Date.now() - secs * 1000;
    const matches = logFilter(options.processFilter);

    // A running log stream that takes the processes asked for answers for the time it has run; the log is read
    // afresh only for the part of the window before it started, or all of it without one. `preferLive` (the pane's
    // drawer) takes what the stream holds.
    const hasLiveStream = (this.liveLogStreamCounts.get(udid) ?? 0) > 0;
    const liveHasScope = !includeSystem || this.liveLogIncludesSystem.get(udid) === true;
    const startedAt = this.liveLogStartedAt.get(udid) ?? 0;
    const rings = this.logsByUdid.get(udid);
    if (hasLiveStream && liveHasScope && rings && startedAt > 0) {
      const inWindow = (e: LogEntry) => options.preferLive || !(logTime(e) < windowStart);
      const live = recentFrom(rings, includeSystem).filter((e) => inWindow(e) && matches(e));
      if (options.preferLive || live.length >= limit || startedAt <= windowStart) return live.slice(-limit);
      const earlier = await this.readLog(udid, ['--start', logDate(windowStart), '--end', logDate(startedAt + 1000)], includeSystem, limit, matches);
      return [...earlier.filter((e) => logTime(e) < startedAt), ...live].slice(-limit);
    }
    return this.readLog(udid, ['--last', `${secs}s`], includeSystem, limit, matches);
  }

  /**
   * Reads the simulator's log (`log show` with `range`) line by line, keeping the last `keep` lines that match: a
   * minute of system logs while the device folds is about 90 MB. Gives up after 12 s with what it has.
   */
  protected readLog(udid: string, range: string[], includeSystem: boolean, keep: number, matches: (e: LogEntry) => boolean): Promise<LogEntry[]> {
    const appsOnly = includeSystem ? [] : ['--predicate', `processImagePath CONTAINS "${INSTALLED_APP_PATH}"`];
    const child = spawn('xcrun', ['simctl', 'spawn', udid, 'log', 'show', ...range, '--style', 'ndjson', ...appsOnly], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-2000);
    });
    const timer = setTimeout(() => child.kill('SIGTERM'), 12_000);
    return collectLogLines(child.stdout, keep, matches, new Promise<void>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        if (code && code !== 0 && !signal) reject(new Error(stderr.trim() || `log show exited with code ${code}`));
        else resolve();
      });
    }));
  }

  startLogStream(udid: string, onEntry: (entry: LogEntry) => void, options: { includeSystem?: boolean } = {}): LogStreamHandle {
    const includeSystem = options.includeSystem === true;
    // System processes write thousands of lines a second while the device folds or launches apps; without them the
    // stream filters in the simulator, so those lines are never read here.
    const appsOnly = includeSystem ? [] : ['--predicate', `processImagePath CONTAINS "${INSTALLED_APP_PATH}"`];
    const child = spawn('xcrun', ['simctl', 'spawn', udid, 'log', 'stream', '--style', 'ndjson', ...appsOnly], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let pending = '';
    let stopped = false;
    const prevCount = this.liveLogStreamCounts.get(udid) ?? 0;
    if (prevCount === 0) {
      // Reset stale pre-disconnect ring and record fresh coverage start time
      this.logsByUdid.set(udid, { app: [], all: [] });
      this.liveLogStartedAt.set(udid, Date.now());
      this.liveLogIncludesSystem.set(udid, includeSystem);
    }
    const rings = this.logsByUdid.get(udid)!;
    this.liveLogStreamCounts.set(udid, prevCount + 1);

    const decrementCount = () => {
      if (stopped) return;
      stopped = true;
      const next = Math.max(0, (this.liveLogStreamCounts.get(udid) ?? 1) - 1);
      if (next === 0) {
        this.liveLogStreamCounts.delete(udid);
        this.liveLogStartedAt.delete(udid);
        this.liveLogIncludesSystem.delete(udid);
      } else {
        this.liveLogStreamCounts.set(udid, next);
      }
      this.activeStreams.delete(stop);
    };

    child.on('error', decrementCount);
    child.on('exit', decrementCount);

    child.stdout.on('data', (chunk: Buffer) => {
      pending += chunk.toString('utf8');
      const lines = pending.split('\n');
      pending = lines.pop() ?? '';
      for (const line of lines) {
        const entry = parseLogJsonLine(line);
        if (!entry) continue;
        // Trimmed a batch at a time: dropping the oldest line for each new one moves the whole ring every line.
        rings.all.push(entry);
        if (rings.all.length > ALL_RING + RING_SLACK) rings.all.splice(0, rings.all.length - ALL_RING);
        if (entry.source === 'app') {
          rings.app.push(entry);
          if (rings.app.length > APP_RING + RING_SLACK) rings.app.splice(0, rings.app.length - APP_RING);
        }
        onEntry(entry);
      }
    });

    const stop = () => {
      decrementCount();
      try { child.kill('SIGTERM'); } catch {}
    };
    this.activeStreams.add(stop);
    return { stop };
  }

  dispose(): void {
    for (const stop of [...this.activeStreams]) {
      stop();
    }
  }
}
