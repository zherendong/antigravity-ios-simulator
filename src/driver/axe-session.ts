import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

interface PendingCommand {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export type SpawnAxeFn = (
  bin: string,
  args: string[],
) => Pick<ChildProcessWithoutNullStreams, 'stdin' | 'stdout' | 'stderr' | 'on' | 'kill' | 'killed' | 'exitCode'>;

function defaultSpawnAxe(bin: string, args: string[]) {
  return spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'] });
}

function isReadyEnvelope(parsed: unknown): boolean {
  if (!parsed || typeof parsed !== 'object') return false;
  const obj = parsed as Record<string, unknown>;
  return (
    obj.status === 'ready' ||
    obj.type === 'ready' ||
    obj.ready === true ||
    obj.event === 'ready'
  );
}

/**
 * Single persistent `axe serve --udid <udid>` session.
 * Waits for AXe's startup `ready` line before dispatching the first queued command
 * so responses never shift out of order.
 */
export class AxeDeviceSession {
  private child: ReturnType<SpawnAxeFn> | null = null;
  private isReady = false;
  private readyTimer: NodeJS.Timeout | null = null;
  private buffer = '';
  private queue: Array<{ line: string; pending: PendingCommand }> = [];
  private active: PendingCommand | null = null;
  private idleTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly axeBin: string,
    private readonly udid: string,
    private readonly options: { idleMs?: number; readyTimeoutMs?: number; spawnFn?: SpawnAxeFn } = {},
  ) {}

  private failAllPending(err: Error): void {
    if (this.readyTimer) {
      clearTimeout(this.readyTimer);
      this.readyTimer = null;
    }
    if (this.active) {
      clearTimeout(this.active.timer);
      this.active.reject(err);
      this.active = null;
    }
    while (this.queue.length > 0) {
      const item = this.queue.shift()!;
      clearTimeout(item.pending.timer);
      item.pending.reject(err);
    }
  }

  private ensureRunning(): void {
    if (this.child && !this.child.killed && this.child.exitCode === null) {
      return;
    }
    this.isReady = false;
    this.buffer = '';

    const spawnFn = this.options.spawnFn ?? defaultSpawnAxe;
    const child = spawnFn(this.axeBin, ['serve', '--udid', this.udid]);
    this.child = child;

    const readyTimeoutMs = this.options.readyTimeoutMs ?? 15000;
    this.readyTimer = setTimeout(() => {
      if (!this.isReady) {
        const err = new Error(`axe serve (${this.udid}) did not emit ready message within ${readyTimeoutMs}ms`);
        this.close();
        this.failAllPending(err);
      }
    }, readyTimeoutMs);

    child.on('error', (err) => {
      this.child = null;
      this.isReady = false;
      this.failAllPending(new Error(`Failed to spawn axe serve: ${err.message}`));
    });

    child.stdout.on('data', (chunk: Buffer) => {
      this.buffer += chunk.toString('utf8');
      const lines = this.buffer.split('\n');
      this.buffer = lines.pop() ?? '';
      for (const raw of lines) {
        const line = raw.trim();
        if (!line) continue;
        this.handleStdoutLine(line);
      }
    });

    child.on('exit', (code) => {
      this.child = null;
      this.isReady = false;
      this.failAllPending(new Error(`axe serve (${this.udid}) exited with code ${code}`));
    });
  }

  private handleStdoutLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      parsed = { raw: line };
    }

    // Consume AXe's startup ready banner before dispatching any queued command
    if (!this.isReady) {
      if (isReadyEnvelope(parsed)) {
        this.isReady = true;
        if (this.readyTimer) {
          clearTimeout(this.readyTimer);
          this.readyTimer = null;
        }
        this.flushNext();
      }
      return;
    }

    if (!this.active) return;
    const current = this.active;
    this.active = null;
    clearTimeout(current.timer);

    if (parsed && typeof parsed === 'object') {
      const obj = parsed as Record<string, unknown>;
      if (obj.error) {
        current.reject(new Error(String(obj.error)));
      } else if (obj.success === false) {
        current.reject(new Error(String(obj.message || obj.error || 'axe serve command failed')));
      } else {
        current.resolve(parsed);
      }
    } else {
      current.resolve(parsed);
    }
    this.flushNext();
  }

  private flushNext(): void {
    if (this.active || this.queue.length === 0) {
      this.bumpIdle();
      return;
    }
    this.ensureRunning();
    if (!this.isReady || !this.child) {
      return; // Wait for startup ready line
    }
    const next = this.queue.shift()!;
    this.active = next.pending;
    this.child.stdin.write(`${next.line}\n`);
  }

  private bumpIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    const idleMs = this.options.idleMs ?? 5 * 60 * 1000;
    this.idleTimer = setTimeout(() => {
      if (!this.active && this.queue.length === 0) {
        this.close();
      }
    }, idleMs);
  }

  send(commandLine: string, timeoutMs = 15000): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.active?.timer === timer) {
          this.active = null;
          this.close();
        } else {
          this.queue = this.queue.filter((item) => item.pending.timer !== timer);
        }
        reject(new Error(`axe serve command timed out: ${commandLine}`));
      }, timeoutMs);

      this.queue.push({ line: commandLine, pending: { resolve, reject, timer } });
      this.flushNext();
    });
  }

  close(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.readyTimer) {
      clearTimeout(this.readyTimer);
      this.readyTimer = null;
    }
    this.isReady = false;
    if (this.child) {
      try { this.child.kill('SIGTERM'); } catch {}
      this.child = null;
    }
  }
}

/**
 * Maintains one persistent `axe serve --udid <udid>` process per booted simulator
 * to keep Xcode 27 `dtuhidd` virtual HID services warm and eliminate per-tap spawn overhead.
 */
export class AxeSessionPool {
  private readonly sessions = new Map<string, AxeDeviceSession>();

  constructor(private readonly axeBin: string) {}

  private getSession(udid: string): AxeDeviceSession {
    let session = this.sessions.get(udid);
    if (!session) {
      session = new AxeDeviceSession(this.axeBin, udid);
      this.sessions.set(udid, session);
    }
    return session;
  }

  send(udid: string, commandLine: string, timeoutMs?: number): Promise<unknown> {
    return this.getSession(udid).send(commandLine, timeoutMs);
  }

  closeDevice(udid: string): void {
    const session = this.sessions.get(udid);
    if (session) {
      session.close();
      this.sessions.delete(udid);
    }
  }

  dispose(): void {
    for (const s of this.sessions.values()) s.close();
    this.sessions.clear();
  }
}
