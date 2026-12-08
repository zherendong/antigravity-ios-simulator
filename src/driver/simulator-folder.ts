import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Where simctl keeps the simulators (its default device set): a folder per simulator. */
export const SIMULATOR_FOLDER = path.join(os.homedir(), 'Library', 'Developer', 'CoreSimulator', 'Devices');

/**
 * Notices simulators booting, shutting down, being created or deleted, from the files simctl keeps for them: it
 * rewrites a simulator's device.plist, which holds its state, the moment the state changes, and adds or removes the
 * simulator's folder. In each simulator's folder only device.plist is followed, not the simulator's own file system
 * inside it, which changes all the time while it runs. `onChange` runs once a burst of changes has settled.
 */
export class SimulatorFolderWatch {
  private top: fs.FSWatcher | null = null;
  private readonly simulators = new Map<string, fs.FSWatcher>();
  private settle: NodeJS.Timeout | null = null;

  constructor(
    private readonly onChange: () => void,
    private readonly folder = SIMULATOR_FOLDER,
    private readonly settleMs = 150,
  ) {}

  /** Starts following the folder; false when it cannot be followed (it does not exist before the first simulator). */
  start(): boolean {
    if (this.top) return true;
    try {
      this.top = fs.watch(this.folder, () => {
        this.followSimulators();  // one created or deleted
        this.changed();
      });
    } catch {
      return false;
    }
    this.top.on('error', () => this.stop());
    this.followSimulators();
    return true;
  }

  stop(): void {
    this.top?.close();
    this.top = null;
    for (const watcher of this.simulators.values()) watcher.close();
    this.simulators.clear();
    if (this.settle) clearTimeout(this.settle);
    this.settle = null;
  }

  /** Follows the device.plist of each simulator now in the folder, and stops following those gone. */
  private followSimulators(): void {
    let names: string[];
    try {
      names = fs.readdirSync(this.folder, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
    } catch {
      return;
    }
    for (const [name, watcher] of this.simulators) {
      if (names.includes(name)) continue;
      watcher.close();
      this.simulators.delete(name);
    }
    for (const name of names) {
      if (this.simulators.has(name)) continue;
      try {
        const watcher = fs.watch(path.join(this.folder, name), (_event, file) => {
          if (String(file) === 'device.plist') this.changed();
        });
        watcher.on('error', () => {
          watcher.close();
          this.simulators.delete(name);
        });
        this.simulators.set(name, watcher);
      } catch {}
    }
  }

  private changed(): void {
    if (this.settle) clearTimeout(this.settle);
    this.settle = setTimeout(() => {
      this.settle = null;
      this.onChange();
    }, this.settleMs);
    this.settle.unref?.();
  }
}
