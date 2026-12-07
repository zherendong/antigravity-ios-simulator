import { spawn } from 'node:child_process';
import { isUIKitOrientation, type UIKitOrientation } from '../shared/orientation.js';
import type { FoldPosition } from '../shared/types.js';

/** A running `native/sim-input` inside one simulator (see the protocol comment in sim-input.m). */
export interface SimInputSession {
  readonly udid: string;
  /** The simulator has a touchscreen this helper can deliver touches to (otherwise use another input path). */
  readonly touchscreenReady: boolean;
  /** The simulator has the keyboard service this helper types through. */
  readonly keyboardReady: boolean;
  /** The simulator has the hardware-button service this helper presses Home, Lock and Siri through. */
  readonly buttonsReady: boolean;
  /** Whether the simulator's app accessibility setting is on, once enableAppAccessibility has been answered. */
  readonly appAccessibility: boolean | null;
  /** A foldable (two built-in displays) whose hinge this helper can move. */
  readonly foldReady: boolean;
  /** A foldable's display in use (cover while closed, inner while open), with its size in pixels. */
  readonly display: FoldDisplay | null;
  /** A foldable's hinge angle in degrees as CoreMotion last reported it (0 closed, 180 open). */
  readonly hinge: number | null;
  /** The orientation of the app on screen, once the helper has reported it. */
  readonly interfaceOrientation: UIKitOrientation | null;
  /** The orientation of the simulated device, once the helper has reported it. */
  readonly deviceOrientation: UIKitOrientation | null;
  /**
   * x and y are normalized to 0..1 in the main display's portrait (panel) coordinates (see toPanelPoint).
   * `edge` marks a touch that starts at the screen's edge, which the system gestures (home, app switcher,
   * Notification Center, Control Center) require.
   */
  down(x: number, y: number, edge?: boolean): void;
  move(x: number, y: number): void;
  up(x: number, y: number): void;
  /** Two fingers at once (pinches, two-finger drags), each point in the same coordinates as down/move/up. */
  twoFingers(phase: 'down' | 'move' | 'up', a: { x: number; y: number }, b: { x: number; y: number }): void;
  /** One keyboard-page HID usage going down or up; keys are delivered in order, at least 8 ms apart. */
  key(usage: number, down: boolean): void;
  /** Inserts text into the focused field as typed, in any script (keep each call under about 600 bytes of UTF-8). */
  text(text: string): void;
  /** A hardware button pressed and held for holdMs (Siri answers about a second, as on a device). */
  pressButton(button: 'home' | 'lock' | 'siri', holdMs?: number): void;
  /** Turns the simulated device; the app on screen follows if it supports that orientation. */
  orientDevice(to: UIKitOrientation): void;
  /**
   * Turns on the simulator's app accessibility setting, so apps load what element readers query; the helper turns
   * it back off when it exits.
   */
  enableAppAccessibility(): void;
  /** Folds a foldable to `degrees` (0 closed, 180 open) over `ms` milliseconds. */
  setHinge(degrees: number, ms?: number): void;
  stop(): void;
}

/** The hinge angle each fold position is set to. At 130° SpringBoard keeps the inner screen whether the hinge comes from closed or from open. */
export const FOLD_HINGE_DEGREES: Record<FoldPosition, number> = { closed: 0, half_open: 130, open: 180 };

/**
 * A foldable's position from the display in use and the hinge angle last read. Readings trail a moving hinge by tens
 * of degrees, so half open and open are told apart halfway between their angles.
 */
export function foldPositionOf(display: FoldDisplay['name'], hinge: number | null): FoldPosition {
  if (display === 'cover') return 'closed';
  return hinge !== null && hinge <= (FOLD_HINGE_DEGREES.half_open + FOLD_HINGE_DEGREES.open) / 2 ? 'half_open' : 'open';
}

/** Which of a foldable's displays is in use, and its size in pixels. */
export interface FoldDisplay {
  name: 'cover' | 'inner';
  width: number;
  height: number;
}

export interface SimInputCallbacks {
  onExit?: (reason: string) => void;
  /** Either orientation changed (or was first reported). */
  onOrientation?: (device: UIKitOrientation | null, screen: UIKitOrientation | null) => void;
  /** A foldable's display in use changed (or was first reported). */
  onDisplay?: (display: FoldDisplay) => void;
  /** A foldable's hinge angle changed by a degree or more. */
  onHinge?: (degrees: number) => void;
}

export type SimInputStatus =
  | { kind: 'touchscreen' | 'keyboard' | 'buttons' | 'accessibility' | 'fold'; ready: boolean }
  | { kind: 'display'; display: FoldDisplay }
  | { kind: 'hinge'; degrees: number }
  | { kind: 'orientation' | 'device'; orientation: UIKitOrientation };

/**
 * Reads the helper's status lines ("touchscreen yes", "buttons no", "accessibility yes", "device 3", "orientation 3",
 * ...), which may arrive split across chunks.
 */
export class SimInputStatusParser {
  private pending = '';
  constructor(private readonly onStatus: (status: SimInputStatus) => void) {}

  push(chunk: string): void {
    this.pending += chunk;
    const lines = this.pending.split('\n');
    this.pending = lines.pop() ?? '';
    for (const line of lines) {
      const trimmed = line.trim();
      const service = /^(touchscreen|keyboard|buttons|accessibility|fold) (yes|no)$/.exec(trimmed);
      if (service) {
        this.onStatus({ kind: service[1] as 'touchscreen' | 'keyboard' | 'buttons' | 'accessibility' | 'fold', ready: service[2] === 'yes' });
        continue;
      }
      const display = /^display (cover|inner) (\d+)x(\d+)$/.exec(trimmed);
      if (display) {
        this.onStatus({ kind: 'display', display: { name: display[1] as 'cover' | 'inner', width: Number(display[2]), height: Number(display[3]) } });
        continue;
      }
      const hinge = /^hinge (\d+(?:\.\d+)?)$/.exec(trimmed);
      if (hinge) {
        this.onStatus({ kind: 'hinge', degrees: Number(hinge[1]) });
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
  const ready = { touchscreen: false, keyboard: false, buttons: false };
  let appAccessibility: boolean | null = null;
  let foldReady = false;
  let foldDisplay: FoldDisplay | null = null;
  let hinge: number | null = null;
  let screen: UIKitOrientation | null = null;
  let device: UIKitOrientation | null = null;
  let ended = false;
  let stderrTail = '';
  const parser = new SimInputStatusParser((status) => {
    if (status.kind === 'display') {
      const changed = foldDisplay?.name !== status.display.name;
      foldDisplay = status.display;
      if (changed && !ended) callbacks.onDisplay?.(status.display);
      return;
    }
    if (status.kind === 'hinge') {
      hinge = status.degrees;
      if (!ended) callbacks.onHinge?.(status.degrees);
      return;
    }
    if ('ready' in status) {
      if (status.kind === 'accessibility') appAccessibility = status.ready;
      else if (status.kind === 'fold') foldReady = status.ready;
      else ready[status.kind] = status.ready;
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
    get keyboardReady() {
      return ready.keyboard && !ended;
    },
    get buttonsReady() {
      return ready.buttons && !ended;
    },
    get appAccessibility() {
      return ended ? null : appAccessibility;
    },
    get foldReady() {
      return foldReady && !ended;
    },
    get display() {
      return ended ? null : foldDisplay;
    },
    get hinge() {
      return ended ? null : hinge;
    },
    get interfaceOrientation() {
      return screen;
    },
    get deviceOrientation() {
      return device;
    },
    down: (x, y, edge) => write(`down ${point(x, y)}${edge ? ' edge' : ''}`),
    move: (x, y) => write(`move ${point(x, y)}`),
    up: (x, y) => write(`up ${point(x, y)}`),
    twoFingers: (phase, a, b) => write(`${phase}2 ${point(a.x, a.y)} ${point(b.x, b.y)}`),
    key: (usage, down) => write(`key ${Math.round(usage)} ${down ? 1 : 0}`),
    text: (text) => write(`text ${Buffer.from(text, 'utf8').toString('base64')}`),
    pressButton: (button, holdMs) => write(holdMs ? `button ${button} ${Math.round(holdMs)}` : `button ${button}`),
    orientDevice: (to) => write(`orient ${to}`),
    enableAppAccessibility: () => write('accessibility on'),
    setHinge: (degrees, ms) => write(`hinge ${Math.round(Math.max(0, Math.min(180, degrees)))}${ms !== undefined ? ` ${Math.round(ms)}` : ''}`),
    stop() {
      if (ended) return;
      ended = true;
      try { child.stdin.end(); } catch {}
      try { child.kill('SIGTERM'); } catch {}
    },
  };
}
