import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SimulatorFolderWatch } from '../src/driver/simulator-folder.js';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Writes a file the way simctl rewrites device.plist: a temporary file renamed over it. */
function rewrite(file: string, text: string): void {
  const temp = `${file}.sb-test-${Math.random().toString(36).slice(2)}`;
  fs.writeFileSync(temp, text);
  fs.renameSync(temp, file);
}

describe('SimulatorFolderWatch', () => {
  let folder = '';
  let watch: SimulatorFolderWatch | null = null;
  afterEach(() => {
    watch?.stop();
    watch = null;
    if (folder) fs.rmSync(folder, { recursive: true, force: true });
  });

  it("notices simulators' state files and simulators coming and going, not the files inside them", async () => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'simulators-'));
    const first = path.join(folder, 'A');
    fs.mkdirSync(path.join(first, 'data'), { recursive: true });
    fs.writeFileSync(path.join(first, 'device.plist'), 'state 1');
    let changes = 0;
    watch = new SimulatorFolderWatch(() => changes++, folder, 50);
    expect(watch.start()).toBe(true);
    await wait(400);
    changes = 0;  // the system may still report the folder's setup, made just before the watch started

    fs.writeFileSync(path.join(first, 'data', 'log.txt'), 'the simulator writes all the time');
    await wait(200);
    expect(changes).toBe(0);

    rewrite(path.join(first, 'device.plist'), 'state 3');  // booted
    await wait(200);
    expect(changes).toBe(1);

    const second = path.join(folder, 'B');
    fs.mkdirSync(second);  // created
    await wait(200);
    expect(changes).toBe(2);
    rewrite(path.join(second, 'device.plist'), 'state 3');  // and followed from then on
    await wait(200);
    expect(changes).toBe(3);
  });

  it('says so when the folder does not exist', () => {
    watch = new SimulatorFolderWatch(() => {}, path.join(os.tmpdir(), 'no-such-simulators-folder'));
    expect(watch.start()).toBe(false);
  });
});
