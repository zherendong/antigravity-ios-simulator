import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Orientation } from '../shared/types.js';

/**
 * The orientation of the app on screen, as UIKit's UIInterfaceOrientation: 1 portrait, 2 portrait upside down,
 * 3 landscape right (the top of the device on the left), 4 landscape left (the top of the device on the right).
 */
export type InterfaceOrientation = 1 | 2 | 3 | 4;

/** A running `native/sim-input` inside one simulator (see the protocol comment in sim-input.m). */
export interface SimInputSession {
  readonly udid: string;
  /** The simulator has a touchscreen this helper can deliver touches to (otherwise use another input path). */
  readonly touchscreenReady: boolean;
  /** The simulator has the hardware-button service this helper presses Home through. */
  readonly buttonsReady: boolean;
  /** The orientation of the app on screen, once the helper has reported it. */
  readonly interfaceOrientation: InterfaceOrientation | null;
  /** x and y are normalized to 0..1 in the main display's portrait (panel) coordinates; see toPanelPoint. */
  down(x: number, y: number): void;
  move(x: number, y: number): void;
  up(x: number, y: number): void;
  pressHome(): void;
  /** Turns the simulated device; landscape is the device turned counter-clockwise (top on the left). */
  rotate(to: Orientation): void;
  stop(): void;
}

export interface SimInputCallbacks {
  onExit?: (reason: string) => void;
  onOrientation?: (orientation: InterfaceOrientation) => void;
}

export type SimInputStatus =
  | { kind: 'touchscreen' | 'buttons'; ready: boolean }
  | { kind: 'orientation'; orientation: InterfaceOrientation };

export function isLandscape(orientation: InterfaceOrientation | null): boolean {
  return orientation === 3 || orientation === 4;
}

/**
 * Converts a point normalized to the upright screen (what the viewer sees) into the panel's portrait
 * coordinates, which is how the touchscreen reads touches in every orientation.
 */
export function toPanelPoint(x: number, y: number, orientation: InterfaceOrientation | null): { x: number; y: number } {
  switch (orientation) {
    case 2:
      return { x: 1 - x, y: 1 - y };
    case 3:
      return { x: 1 - y, y: x };
    case 4:
      return { x: y, y: 1 - x };
    default:
      return { x, y };
  }
}

/** The helper is built next to the bundled server: dist/server/index.js -> dist/bin/sim-input. */
export function findSimInputBinary(): string | null {
  if (process.platform !== 'darwin') return null;
  const candidate = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'sim-input');
  return fs.existsSync(candidate) ? candidate : null;
}

/** Reads the helper's status lines ("touchscreen yes", "buttons no", "orientation 3", ...), which may arrive split across chunks. */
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
      const orientation = /^orientation ([1-4])$/.exec(trimmed);
      if (orientation) this.onStatus({ kind: 'orientation', orientation: Number(orientation[1]) as InterfaceOrientation });
    }
  }
}

/** Starts the helper inside the simulator with `xcrun simctl spawn`; it exits when its stdin closes. */
export function startSimInput(binary: string, udid: string, callbacks: SimInputCallbacks = {}): SimInputSession {
  const child = spawn('xcrun', ['simctl', 'spawn', udid, binary], { stdio: ['pipe', 'pipe', 'pipe'] });
  const ready = { touchscreen: false, buttons: false };
  let orientation: InterfaceOrientation | null = null;
  let ended = false;
  let stderrTail = '';
  const parser = new SimInputStatusParser((status) => {
    if (status.kind === 'orientation') {
      orientation = status.orientation;
      if (!ended) callbacks.onOrientation?.(status.orientation);
    } else {
      ready[status.kind] = status.ready;
    }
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
      return orientation;
    },
    down: (x, y) => write(`down ${point(x, y)}`),
    move: (x, y) => write(`move ${point(x, y)}`),
    up: (x, y) => write(`up ${point(x, y)}`),
    pressHome: () => write('button home'),
    rotate: (to) => write(`orient ${to === 'landscape' ? 3 : 1}`),  // UIDeviceOrientation portrait / landscape left
    stop() {
      if (ended) return;
      ended = true;
      try { child.stdin.end(); } catch {}
      try { child.kill('SIGTERM'); } catch {}
    },
  };
}
