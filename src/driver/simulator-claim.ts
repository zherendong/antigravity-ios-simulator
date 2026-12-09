import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Where the copies of the plugin on this Mac note which simulator each drives (shared by all of a user's processes). */
export const CLAIMS_FOLDER = path.join(os.homedir(), 'Library', 'Caches', 'antigravity-ios-simulator', 'claims');

/**
 * Which copy of the plugin drives a simulator's input. Copies running in different windows or hosts would otherwise
 * each run an input helper inside the same simulator, and two helpers disturb each other's folds (the hinge stalls,
 * the device ends at the lock screen). The copy that needs the helper claims the simulator by writing its process id
 * to a file named after it; the others see the file change and stop their own helper until they need it again, so the
 * window in use always drives the simulator.
 */
export class SimulatorClaims {
  private watcher: fs.FSWatcher | null = null;
  /** The simulators this copy has claimed and not given up. */
  private readonly held = new Set<string>();

  constructor(
    private readonly folder = CLAIMS_FOLDER,
    private readonly pid = process.pid,
  ) {}

  /** Claims `udid` for this copy; another copy holding it gives it up when it sees the change. */
  claim(udid: string): void {
    this.held.add(udid);
    try {
      fs.mkdirSync(this.folder, { recursive: true });
      const file = path.join(this.folder, udid);
      const temp = `${file}.${this.pid}`;
      fs.writeFileSync(temp, String(this.pid));
      fs.renameSync(temp, file);
    } catch {}
  }

  /** This copy no longer drives `udid` (its helper stopped): the claim goes, unless another copy has taken it. */
  release(udid: string): void {
    this.held.delete(udid);
    if (this.holder(udid) !== this.pid) return;
    try {
      fs.unlinkSync(path.join(this.folder, udid));
    } catch {}
  }

  /** The process id of the copy that claimed `udid` last, while that process still runs; null without one. */
  holder(udid: string): number | null {
    let pid: number;
    try {
      pid = Number(fs.readFileSync(path.join(this.folder, udid), 'utf8'));
    } catch {
      return null;
    }
    if (!Number.isInteger(pid) || pid <= 0) return null;
    if (pid === this.pid) return pid;
    try {
      process.kill(pid, 0);
      return pid;
    } catch (err: any) {
      return err?.code === 'EPERM' ? pid : null;  // a process of another user still counts
    }
  }

  /** Calls `onTaken` with a simulator this copy held once another copy has claimed it. */
  watch(onTaken: (udid: string) => void): void {
    if (this.watcher) return;
    try {
      fs.mkdirSync(this.folder, { recursive: true });
      this.watcher = fs.watch(this.folder, (_event, file) => {
        const udid = String(file ?? '');
        if (!this.held.has(udid)) return;
        const holder = this.holder(udid);
        if (holder === null || holder === this.pid) return;
        this.held.delete(udid);
        onTaken(udid);
      });
      this.watcher.on('error', () => this.close());
    } catch {}
  }

  close(): void {
    this.watcher?.close();
    this.watcher = null;
  }
}
