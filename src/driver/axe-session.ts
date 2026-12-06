import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

interface PendingCommand {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

class AxeDeviceSession {
  private child: ChildProcessWithoutNullStreams | null = null;
  private buffer = '';
  private queue: Array<{ line: string; pending: PendingCommand }> = [];
  private active: PendingCommand | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private readonly idleMs: number;

  constructor(
    private readonly axeBin: string,
    private readonly udid: string,
    idleMs = 5 * 60 * 1000,
  ) {
    this.idleMs = idleMs;
  }

  private ensureRunning(): void {
    if (this.child && !this.child.killed && this.child.exitCode === null) {
      return;
    }
    const child = spawn(this.axeBin, ['serve', '--udid', this.udid], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    this.buffer = '';

    child.stdout.on('data', (chunk: Buffer) => {
      this.buffer += chunk.toString('utf8');
      const lines = this.buffer.split('\n');
      this.buffer = lines.pop() ?? '';
      for (const raw of lines) {
        const line = raw.trim();
        if (!line) continue;
        this.handleResponseLine(line);
      }
    });

    child.on('exit', (code) => {
      const err = new Error(`axe serve (${this.udid}) exited with code ${code}`);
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
      this.child = null;
    });
  }

  private handleResponseLine(line: string): void {
    if (!this.active) return;
    const current = this.active;
    this.active = null;
    clearTimeout(current.timer);

    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object' && parsed.error) {
        current.reject(new Error(String(parsed.error)));
      } else {
        current.resolve(parsed);
      }
    } catch {
      current.resolve({ raw: line });
    }
    this.flushNext();
  }

  private flushNext(): void {
    if (this.active || this.queue.length === 0) {
      this.bumpIdle();
      return;
    }
    this.ensureRunning();
    const next = this.queue.shift()!;
    this.active = next.pending;
    this.child!.stdin.write(`${next.line}\n`);
  }

  private bumpIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (!this.active && this.queue.length === 0) {
        this.close();
      }
    }, this.idleMs);
  }

  send(commandLine: string, timeoutMs = 15000): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.active?.timer === timer) {
          this.active = null;
          this.close(); // force restart stuck session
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
