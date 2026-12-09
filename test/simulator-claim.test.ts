import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SimulatorClaims } from '../src/driver/simulator-claim.js';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const UDID = '2A603F01-BE98-4784-8F20-6CF8A3F04C58';

describe('SimulatorClaims', () => {
  let folder = '';
  const open: SimulatorClaims[] = [];
  afterEach(() => {
    for (const claims of open.splice(0)) claims.close();
    if (folder) fs.rmSync(folder, { recursive: true, force: true });
  });

  it('tells the copy that held a simulator when another copy claims it', async () => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'claims-'));
    const here = new SimulatorClaims(folder, process.pid);
    const there = new SimulatorClaims(folder, process.ppid);  // another running process stands for another copy
    open.push(here, there);
    const taken: string[] = [];
    here.watch((udid) => taken.push(udid));
    here.claim(UDID);
    expect(here.holder(UDID)).toBe(process.pid);
    await wait(300);
    expect(taken).toEqual([]);  // its own claim is not a loss

    there.claim(UDID);
    await wait(300);
    expect(taken).toEqual([UDID]);
    expect(here.holder(UDID)).toBe(process.ppid);
    here.release(UDID);  // giving it up leaves the other copy's claim alone
    expect(there.holder(UDID)).toBe(process.ppid);
    there.release(UDID);
    expect(there.holder(UDID)).toBeNull();
  });

  it('ignores a claim left by a process that has exited', () => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'claims-'));
    fs.writeFileSync(path.join(folder, UDID), '999999');
    expect(new SimulatorClaims(folder).holder(UDID)).toBeNull();
  });
});
