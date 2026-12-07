import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** A running `native/sim-input` inside one simulator (see the protocol comment in sim-input.m). */
export interface SimInputSession {
  readonly udid: string;
  /** The simulator has a touchscreen this helper can deliver touches to (otherwise use another input path). */
  readonly touchscreenReady: boolean;
  /** x and y are normalized to 0..1 in the main display's portrait coordinates. */
  down(x: number, y: number): void;
  move(x: number, y: number): void;
  up(x: number, y: number): void;
  stop(): void;
}

/** The helper is built next to the bundled server: dist/server/index.js -> dist/bin/sim-input. */
export function findSimInputBinary(): string | null {
  if (process.platform !== 'darwin') return null;
  const candidate = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'sim-input');
  return fs.existsSync(candidate) ? candidate : null;
}

/** Reads the helper's status lines ("touchscreen yes" / "touchscreen no"), which may arrive split across chunks. */
export class SimInputStatusParser {
  private pending = '';
  constructor(private readonly onTouchscreen: (ready: boolean) => void) {}

  push(chunk: string): void {
    this.pending += chunk;
    const lines = this.pending.split('\n');
    this.pending = lines.pop() ?? '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed === 'touchscreen yes') this.onTouchscreen(true);
      else if (trimmed === 'touchscreen no') this.onTouchscreen(false);
    }
  }
}

/** Starts the helper inside the simulator with `xcrun simctl spawn`; it exits when its stdin closes. */
export function startSimInput(binary: string, udid: string, onExit?: (reason: string) => void): SimInputSession {
  const child = spawn('xcrun', ['simctl', 'spawn', udid, binary], { stdio: ['pipe', 'pipe', 'pipe'] });
  let ready = false;
  let ended = false;
  let stderrTail = '';
  const parser = new SimInputStatusParser((value) => {
    ready = value;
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
    ready = false;
    onExit?.(reason);
  };
  child.on('error', (err) => finish(`sim-input could not start: ${err.message}`));
  child.on('exit', (code, signal) =>
    finish(`sim-input stopped (code=${code ?? 'null'}, signal=${signal ?? 'none'})${stderrTail.trim() ? `: ${stderrTail.trim()}` : ''}`),
  );

  const write = (command: string, x: number, y: number) => {
    if (ended) return;
    child.stdin.write(`${command} ${x.toFixed(5)} ${y.toFixed(5)}\n`);
  };
  return {
    udid,
    get touchscreenReady() {
      return ready && !ended;
    },
    down: (x, y) => write('down', x, y),
    move: (x, y) => write('move', x, y),
    up: (x, y) => write('up', x, y),
    stop() {
      if (ended) return;
      ended = true;
      ready = false;
      try { child.stdin.end(); } catch {}
      try { child.kill('SIGTERM'); } catch {}
    },
  };
}
