import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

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

export function isAxeReadyEnvelope(parsed: unknown): boolean {
  if (!parsed || typeof parsed !== 'object') return false;
  const obj = parsed as Record<string, any>;
  if (obj.data && typeof obj.data === 'object') {
    const data = obj.data as Record<string, any>;
    if (data.ready === true) return true;
    if (data.result && typeof data.result === 'object' && data.result.ready === true) {
      return true;
    }
  }
  return (
    obj.status === 'ready' ||
    obj.type === 'ready' ||
    obj.ready === true ||
    obj.event === 'ready'
  );
}

export function formatAxeError(obj: Record<string, unknown>): string {
  const err = obj.error;
  if (err && typeof err === 'object') {
    const e = err as Record<string, unknown>;
    const code = e.code !== undefined ? String(e.code) : '';
    const msg = e.message !== undefined ? String(e.message) : JSON.stringify(e);
    return code ? `[${code}] ${msg}` : msg;
  }
  if (typeof err === 'string' && err.trim()) return err;
  if (typeof obj.message === 'string' && obj.message.trim()) return obj.message;
  return 'axe serve command failed';
}

export class AxeDeviceSession {
  private child: ReturnType<SpawnAxeFn> | null = null;
  private isReady = false;
  private readyTimer: NodeJS.Timeout | null = null;
  private buffer = '';
  private queue: Array<{ line: string; pending: PendingCommand }> = [];
  private active: PendingCommand | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  /**
   * A child we asked to exit. Its replacement is not spawned until it has gone: AXe allows one command at a
   * time per simulator across processes ("Another AXe command is using the simulator").
   */
  private exitingChild: ReturnType<SpawnAxeFn> | null = null;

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
    if (this.exitingChild) return;  // spawned when the previous child exits (see resetChild)
    this.isReady = false;
    this.buffer = '';

    const spawnFn = this.options.spawnFn ?? defaultSpawnAxe;
    const child = spawnFn(this.axeBin, ['serve', '--udid', this.udid]);
    const decoder = new StringDecoder('utf8');
    this.child = child;

    const readyTimeoutMs = this.options.readyTimeoutMs ?? 15000;
    this.readyTimer = setTimeout(() => {
      if (this.child === child && !this.isReady) {
        const err = new Error(`axe serve (${this.udid}) did not emit ready message within ${readyTimeoutMs}ms`);
        this.resetChild();
        this.failAllPending(err);
      }
    }, readyTimeoutMs);

    child.on('error', (err) => {
      if (this.child !== child) return;
      this.child = null;
      this.isReady = false;
      this.failAllPending(new Error(`Failed to spawn axe serve: ${err.message}`));
    });

    child.stdout.on('data', (chunk: Buffer) => {
      if (this.child !== child) return;
      this.buffer += decoder.write(chunk);
      const lines = this.buffer.split('\n');
      this.buffer = lines.pop() ?? '';
      for (const raw of lines) {
        const line = raw.trim();
        if (!line) continue;
        this.handleStdoutLine(line);
      }
    });

    child.on('exit', (code) => {
      if (this.child !== child) return;
      const tail = (this.buffer + decoder.end()).trim();
      this.buffer = '';
      // Only honor a trailing buffer on clean exit AND when it parses as complete JSON
      if (code === 0 && tail) {
        try {
          JSON.parse(tail);
          this.handleStdoutLine(tail);
        } catch {
          // Incomplete trailing fragment -> reject pending command below
        }
      }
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
      // Incomplete / non-JSON line must not be treated as a successful AXe reply
      if (this.isReady && this.active) {
        const current = this.active;
        this.active = null;
        clearTimeout(current.timer);
        current.reject(new Error(`Invalid JSON reply from axe serve: ${line.slice(0, 120)}`));
        this.flushNext();
      }
      return;
    }

    if (!this.isReady) {
      if (isAxeReadyEnvelope(parsed)) {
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
      if (obj.error || obj.success === false) {
        current.reject(new Error(formatAxeError(obj)));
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
      return;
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
        this.resetChild();
      }
    }, idleMs);
  }

  send(commandLine: string, timeoutMs = 15000): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.active?.timer === timer) {
          this.active = null;
          this.resetChild();
          reject(new Error(`axe serve command timed out: ${commandLine}`));
          // Immediately dispatch any command queued behind the timed-out one on a fresh child
          this.flushNext();
          return;
        }
        this.queue = this.queue.filter((item) => item.pending.timer !== timer);
        reject(new Error(`axe serve command timed out: ${commandLine}`));
      }, timeoutMs);

      this.queue.push({ line: commandLine, pending: { resolve, reject, timer } });
      this.flushNext();
    });
  }

  /** Tears down only the current child process (used internally for timeout retry & idle eviction). */
  private resetChild(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.readyTimer) {
      clearTimeout(this.readyTimer);
      this.readyTimer = null;
    }
    this.isReady = false;
    this.buffer = '';
    const oldChild = this.child;
    this.child = null;
    if (oldChild) {
      try { oldChild.kill('SIGTERM'); } catch {}
      if (oldChild.exitCode === null) {
        this.exitingChild = oldChild;
        const gone = () => {
          if (this.exitingChild !== oldChild) return;
          this.exitingChild = null;
          clearTimeout(forceKill);
          this.flushNext();
        };
        const forceKill = setTimeout(() => {
          try { oldChild.kill('SIGKILL'); } catch {}
          gone();
        }, 1000);
        oldChild.on('exit', gone);
      }
    }
  }

  /** Closes the session and resolves once its `axe serve` has exited (killed after 1 s at the latest). */
  closeAndWait(): Promise<void> {
    this.close();
    const exiting = this.exitingChild;
    if (!exiting) return Promise.resolve();
    return new Promise((resolve) => {
      exiting.on('exit', () => resolve());
      setTimeout(resolve, 1200);
    });
  }

  /** Explicit session close: kills child AND rejects/clears all pending & queued commands. */
  close(): void {
    this.resetChild();
    this.failAllPending(new Error(`axe serve (${this.udid}) session closed`));
  }
}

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

  // Sessions are closed but kept: a session remembers a child that is still exiting, and its replacement
  // waits for it. Dropping the session would let a fresh one start a second `axe serve` at once.
  closeDevice(udid: string): void {
    this.sessions.get(udid)?.close();
  }

  dispose(): void {
    for (const session of this.sessions.values()) session.close();
  }

  /** Closes every session and waits for their `axe serve` processes to exit, so a next server starts clean. */
  async disposeAndWait(): Promise<void> {
    await Promise.all([...this.sessions.values()].map((session) => session.closeAndWait()));
  }
}
