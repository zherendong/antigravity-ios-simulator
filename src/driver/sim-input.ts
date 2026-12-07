import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isUIKitOrientation, type UIKitOrientation } from '../shared/orientation.js';

/** A running `native/sim-input` inside one simulator (see the protocol comment in sim-input.m). */
export interface SimInputSession {
  readonly udid: string;
  /** The simulator has a touchscreen this helper can deliver touches to (otherwise use another input path). */
  readonly touchscreenReady: boolean;
  /** The simulator has the hardware-button service this helper presses Home through. */
  readonly buttonsReady: boolean;
  /** The orientation of the app on screen, once the helper has reported it. */
  readonly interfaceOrientation: UIKitOrientation | null;
  /** The orientation of the simulated device, once the helper has reported it. */
  readonly deviceOrientation: UIKitOrientation | null;
  /** x and y are normalized to 0..1 in the main display's portrait (panel) coordinates (see toPanelPoint). */
  down(x: number, y: number): void;
  move(x: number, y: number): void;
  up(x: number, y: number): void;
  pressHome(): void;
  /** Turns the simulated device; the app on screen follows if it supports that orientation. */
  orientDevice(to: UIKitOrientation): void;
  stop(): void;
}

export interface SimInputCallbacks {
  onExit?: (reason: string) => void;
  /** Either orientation changed (or was first reported). */
  onOrientation?: (device: UIKitOrientation | null, screen: UIKitOrientation | null) => void;
}

export type SimInputStatus =
  | { kind: 'touchscreen' | 'buttons'; ready: boolean }
  | { kind: 'orientation' | 'device'; orientation: UIKitOrientation };

/** The helper is built next to the bundled server: dist/server/index.js -> dist/bin/sim-input. */
export function findSimInputBinary(): string | null {
  if (process.platform !== 'darwin') return null;
  const candidate = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'sim-input');
  return fs.existsSync(candidate) ? candidate : null;
}

/** Reads the helper's status lines ("touchscreen yes", "buttons no", "device 3", "orientation 3", ...), which may arrive split across chunks. */
export class SimInputStatusParser {
  private pending = '';
  constructor(private readonly onStatus: (status: SimInputStatus) => void) {}

  push(chunk: string): void {
    this.pending += chunk;
    const lines = this.pending.split('\n');
    this.pending = lines.pop() ?? '';
    for (const line of lines) {
      const trimmed = line.trim();
      const service = /^(touchscreen|buttons) (yes|no)$/.exec(trimmed);
      if (service) {
        this.onStatus({ kind: service[1] as 'touchscreen' | 'buttons', ready: service[2] === 'yes' });
        continue;
      }
      const orientation = /^(orientation|device) ([1-4])$/.exec(trimmed);
      const value = orientation ? Number(orientation[2]) : null;
      if (orientation && isUIKitOrientation(value)) this.onStatus({ kind: orientation[1] as 'orientation' | 'device', orientation: value });
    }
  }
}

/** Starts the helper inside the simulator with `xcrun simctl spawn`; it exits when its stdin closes. */
export function startSimInput(binary: string, udid: string, callbacks: SimInputCallbacks = {}): SimInputSession {
  const child = spawn('xcrun', ['simctl', 'spawn', udid, binary], { stdio: ['pipe', 'pipe', 'pipe'] });
  const ready = { touchscreen: false, buttons: false };
  let screen: UIKitOrientation | null = null;
  let device: UIKitOrientation | null = null;
  let ended = false;
  let stderrTail = '';
  const parser = new SimInputStatusParser((status) => {
    if ('ready' in status) {
      ready[status.kind] = status.ready;
      return;
    }
    if (status.kind === 'orientation') screen = status.orientation;
    else device = status.orientation;
    if (!ended) callbacks.onOrientation?.(device, screen);
  });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => parser.push(chunk));
  child.stderr.on('data', (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString('utf8')).slice(-1000);
  });
  child.stdin.on('error', () => {});
  const finish = (reason: string) => {
    if (ended) return;
    ended = true;
    callbacks.onExit?.(reason);
  };
  child.on('error', (err) => finish(`sim-input could not start: ${err.message}`));
  child.on('exit', (code, signal) =>
    finish(`sim-input stopped (code=${code ?? 'null'}, signal=${signal ?? 'none'})${stderrTail.trim() ? `: ${stderrTail.trim()}` : ''}`),
  );

  const write = (line: string) => {
    if (!ended) child.stdin.write(`${line}\n`);
  };
  const point = (x: number, y: number) => `${x.toFixed(5)} ${y.toFixed(5)}`;
  return {
    udid,
    get touchscreenReady() {
      return ready.touchscreen && !ended;
    },
    get buttonsReady() {
      return ready.buttons && !ended;
    },
    get interfaceOrientation() {
      return screen;
    },
    get deviceOrientation() {
      return device;
    },
    down: (x, y) => write(`down ${point(x, y)}`),
    move: (x, y) => write(`move ${point(x, y)}`),
    up: (x, y) => write(`up ${point(x, y)}`),
    pressHome: () => write('button home'),
    orientDevice: (to) => write(`orient ${to}`),
    stop() {
      if (ended) return;
      ended = true;
      try { child.stdin.end(); } catch {}
      try { child.kill('SIGTERM'); } catch {}
    },
  };
}
