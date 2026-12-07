import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** A running `native/sim-input` inside one simulator (see the protocol comment in sim-input.m). */
export interface SimInputSession {
  readonly udid: string;
  /** The simulator has a touchscreen this helper can deliver touches to (otherwise use another input path). */
  readonly touchscreenReady: boolean;
  /** The simulator has the hardware-button service this helper presses Home through. */
  readonly buttonsReady: boolean;
  /** x and y are normalized to 0..1 in the main display's portrait coordinates. */
  down(x: number, y: number): void;
  move(x: number, y: number): void;
  up(x: number, y: number): void;
  pressHome(): void;
  stop(): void;
}

/** The helper is built next to the bundled server: dist/server/index.js -> dist/bin/sim-input. */
export function findSimInputBinary(): string | null {
  if (process.platform !== 'darwin') return null;
  const candidate = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'sim-input');
  return fs.existsSync(candidate) ? candidate : null;
}

export type SimInputService = 'touchscreen' | 'buttons';

/** Reads the helper's status lines ("touchscreen yes", "buttons no", ...), which may arrive split across chunks. */
export class SimInputStatusParser {
  private pending = '';
  constructor(private readonly onStatus: (service: SimInputService, ready: boolean) => void) {}

  push(chunk: string): void {
    this.pending += chunk;
    const lines = this.pending.split('\n');
    this.pending = lines.pop() ?? '';
    for (const line of lines) {
      const match = /^(touchscreen|buttons) (yes|no)$/.exec(line.trim());
      if (match) this.onStatus(match[1] as SimInputService, match[2] === 'yes');
    }
  }
}

/** Starts the helper inside the simulator with `xcrun simctl spawn`; it exits when its stdin closes. */
export function startSimInput(binary: string, udid: string, onExit?: (reason: string) => void): SimInputSession {
  const child = spawn('xcrun', ['simctl', 'spawn', udid, binary], { stdio: ['pipe', 'pipe', 'pipe'] });
  const ready = { touchscreen: false, buttons: false };
  let ended = false;
  let stderrTail = '';
  const parser = new SimInputStatusParser((service, value) => {
    ready[service] = value;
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
    onExit?.(reason);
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
    down: (x, y) => write(`down ${point(x, y)}`),
    move: (x, y) => write(`move ${point(x, y)}`),
    up: (x, y) => write(`up ${point(x, y)}`),
    pressHome: () => write('button home'),
    stop() {
      if (ended) return;
      ended = true;
      try { child.stdin.end(); } catch {}
      try { child.kill('SIGTERM'); } catch {}
    },
  };
}
