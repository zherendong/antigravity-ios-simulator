import { spawn } from 'node:child_process';
import type { AxNode } from '../shared/types.js';

/** A running `native/sim-ax` for one simulator (see the protocol comment in sim-ax.m). */
export interface SimAxSession {
  readonly udid: string;
  /** True once the helper has exited; a new session is needed. */
  readonly ended: boolean;
  /** The element tree of the app in front. Rejects when the helper fails or does not answer within timeoutMs. */
  readTree(timeoutMs?: number): Promise<AxNode>;
  stop(): void;
}

export interface SimAxCallbacks {
  onExit?: (reason: string) => void;
}

/** A failure the helper reported; `retry` marks one that usually passes within seconds (no app in front yet). */
export class SimAxError extends Error {
  constructor(message: string, readonly retry: boolean) {
    super(message);
  }
}

/** The first tree starts the translator, which takes a second or two; later ones take tens of milliseconds. */
export const SIM_AX_TIMEOUT_MS = 15_000;

/**
 * An app whose accessibility support is not loaded yet (it started while the simulator's app accessibility setting
 * was off) answers with an empty, zero-sized application element.
 */
export function isUnloadedApp(tree: AxNode): boolean {
  return (tree.children?.length ?? 0) === 0 && tree.frame.width === 0 && tree.frame.height === 0;
}

function toNumber(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function optionalText(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** Checks a node of the helper's reply and gives it the server's shape. */
export function toAxNode(raw: any): AxNode {
  const frame = raw?.frame ?? {};
  return {
    type: typeof raw?.type === 'string' && raw.type ? raw.type : 'Other',
    label: optionalText(raw?.label),
    identifier: optionalText(raw?.identifier),
    value: optionalText(raw?.value),
    enabled: raw?.enabled !== false,
    frame: { x: toNumber(frame.x), y: toNumber(frame.y), width: toNumber(frame.width), height: toNumber(frame.height) },
    children: Array.isArray(raw?.children) ? raw.children.map(toAxNode) : [],
  };
}

interface Pending {
  resolve: (tree: AxNode) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

/** Starts the helper on the Mac for one simulator; it exits when its stdin closes. */
export function startSimAx(
  binary: string,
  udid: string,
  developerDir: string | null,
  callbacks: SimAxCallbacks = {},
): SimAxSession {
  const args = ['--udid', udid, ...(developerDir ? ['--developer-dir', developerDir] : [])];
  const child = spawn(binary, args, { stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map<number, Pending>();
  let nextId = 1;
  let ended = false;
  let startError = '';
  let stderrTail = '';
  let buffered = '';

  const finish = (reason: string) => {
    if (ended) return;
    ended = true;
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(new Error(reason));
    }
    pending.clear();
    callbacks.onExit?.(reason);
  };

  const handleLine = (line: string) => {
    let message: any;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message && message.ready === false) {
      startError = String(message.error ?? 'sim-ax could not start');
      return;
    }
    const request = typeof message?.id === 'number' ? pending.get(message.id) : undefined;
    if (!request) return;  // a reply that came after its request timed out
    pending.delete(message.id);
    clearTimeout(request.timer);
    if (message.ok && message.tree) request.resolve(toAxNode(message.tree));
    else request.reject(new SimAxError(String(message.error ?? 'sim-ax could not read the element tree'), message.retry === true));
  };

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buffered += chunk;
    const lines = buffered.split('\n');
    buffered = lines.pop() ?? '';
    for (const line of lines) if (line.trim()) handleLine(line);
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString('utf8')).slice(-1000);
  });
  child.stdin.on('error', () => {});
  child.on('error', (err) => finish(`sim-ax could not start: ${err.message}`));
  child.on('exit', (code, signal) => {
    const detail = startError || stderrTail.trim();
    finish(`sim-ax stopped (code=${code ?? 'null'}, signal=${signal ?? 'none'})${detail ? `: ${detail}` : ''}`);
  });

  const stop = () => {
    if (ended) return;
    try { child.stdin.end(); } catch {}
    try { child.kill('SIGTERM'); } catch {}
    finish('sim-ax stopped');
  };

  return {
    udid,
    get ended() {
      return ended;
    },
    readTree(timeoutMs = SIM_AX_TIMEOUT_MS) {
      if (ended) return Promise.reject(new Error('sim-ax is not running'));
      const id = nextId++;
      return new Promise<AxNode>((resolve, reject) => {
        // A helper that stops answering is stuck in the simulator; a new one is started for the next request.
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`sim-ax did not answer within ${timeoutMs} ms`));
          stop();
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        child.stdin.write(`tree ${id}\n`);
      });
    },
    stop,
  };
}
