import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { InteractionCoordinator } from '../src/driver/lease.js';
import { inferScreenPoints, parseSimctlDevices } from '../src/driver/simctl-backend.js';
import { PluginStore } from '../src/server/store.js';

describe('simctl device metadata, lease loop, and store security/sync', () => {
  it('discovers user-renamed iPhones and iPads via deviceTypeIdentifier and reports accurate points', () => {
    const simctlJson = JSON.stringify({
      devices: {
        'com.apple.CoreSimulator.SimRuntime.iOS-26-0': [
          {
            udid: '11111111-1111-1111-1111-111111111111',
            name: 'QA Device',
            deviceTypeIdentifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-14-Pro',
            state: 'Booted',
            isAvailable: true,
          },
          {
            udid: '22222222-2222-2222-2222-222222222222',
            name: 'Office iPad',
            deviceTypeIdentifier: 'com.apple.CoreSimulator.SimDeviceType.iPad-Pro-13-inch-M4',
            state: 'Shutdown',
            isAvailable: true,
          },
        ],
        'com.apple.CoreSimulator.SimRuntime.iOS-27-2-iPhone19-4': [
          {
            udid: '33333333-3333-3333-3333-333333333333',
            name: 'iPhone Duo',
            deviceTypeIdentifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-Duo',
            state: 'Shutdown',
            isAvailable: true,
          },
        ],
      },
    });

    const devices = parseSimctlDevices(simctlJson);
    expect(devices.map((d) => [d.name, d.runtime, d.family])).toEqual([
      ['QA Device', 'iOS 26.0', 'iphone'],
      ['iPhone Duo', 'iOS 27.2', 'iphone'],
      ['Office iPad', 'iOS 26.0', 'ipad'],
    ]);
    expect(devices[2].screenPoints).toEqual({ width: 1024, height: 1366, scale: 2 });
    // iPads are matched before the iPhone rules, so "Air" and "mini" mean the iPad models here.
    expect(inferScreenPoints('com.apple.CoreSimulator.SimDeviceType.iPad-Air-11-inch-M4')).toEqual({ width: 834, height: 1194, scale: 2 });
    expect(inferScreenPoints('com.apple.CoreSimulator.SimDeviceType.iPad-mini-A20-Pro')).toEqual({ width: 744, height: 1133, scale: 2 });
    expect(devices[0].screenPoints).toEqual({ width: 393, height: 852, scale: 3 });
    expect(inferScreenPoints('com.apple.CoreSimulator.SimDeviceType.iPhone-Air')).toEqual({
      width: 420,
      height: 912,
      scale: 3,
    });
    expect(inferScreenPoints('com.apple.CoreSimulator.SimDeviceType.iPhone-17')).toEqual({
      width: 402,
      height: 874,
      scale: 3,
    });
    expect(inferScreenPoints('com.apple.CoreSimulator.SimDeviceType.iPhone-17e')).toEqual({
      width: 390,
      height: 844,
      scale: 3,
    });
    expect(inferScreenPoints('com.apple.CoreSimulator.SimDeviceType.iPhone-18-Pro-Max')).toEqual({
      width: 440,
      height: 956,
      scale: 3,
    });
    expect(inferScreenPoints('com.apple.CoreSimulator.SimDeviceType.iPhone-14')).toEqual({
      width: 390,
      height: 844,
      scale: 3,
    });
  });

  it('rechecks human interaction lease if user acts again mid-wait', async () => {
    const coord = new InteractionCoordinator({ leaseMs: 60 });
    coord.recordHumanStep({ kind: 'tap', summary: 'first tap' });

    const t0 = Date.now();
    setTimeout(() => {
      coord.recordHumanStep({ kind: 'tap', summary: 'second tap extending lease' });
    }, 25);

    await coord.waitForHumanLease();
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeGreaterThanOrEqual(75);
  });

  it('stays consistent across concurrent store instances, uses deterministic tie-breaking, and ignores symlinks', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sim-store-test-'));
    const outsideFile = path.join(tmpDir, 'secret.txt');
    fs.writeFileSync(outsideFile, 'do-not-expose', 'utf8');

    try {
      const storeA = new PluginStore(tmpDir, 2);
      const storeB = new PluginStore(tmpDir, 2);

      // Plant a matching symlink inside captures/ pointing outside
      fs.symlinkSync(outsideFile, path.join(tmpDir, 'captures', 'logs-evil123.txt'));

      // Save screenshot -> log -> annotation within the same millisecond (tied mtime):
      // alphabetical filename would put "annotations" first, but creation-order id must keep annotation + log and evict screenshot!
      const a1 = storeA.saveArtifact('screenshots', Buffer.from('one'), 'image/png');
      const a2 = storeB.saveArtifact('logs', Buffer.from('two'), 'text/plain');
      const a3 = storeA.saveArtifact('annotations', Buffer.from('three'), 'image/png');

      // Symlink must never be indexed or readable
      expect(storeB.readArtifact('sim://logs/evil123.txt')).toBeNull();
      expect(storeB.listArtifacts().some((x) => x.uri.includes('evil123'))).toBe(false);

      // Newest annotation MUST survive and oldest screenshot evicted
      expect(storeB.listArtifacts()).toHaveLength(2);
      expect(storeB.readArtifact(a3.uri)?.data.toString('utf8')).toBe('three');
      expect(storeA.readArtifact(a2.uri)?.data.toString('utf8')).toBe('two');
      expect(storeA.readArtifact(a1.uri)).toBeNull();
      // Newest annotation MUST survive even when peer store saves on tied mtime with smaller local saveSeq
      const a4 = storeB.saveArtifact('annotations', Buffer.from('four'), 'image/png');
      expect(storeB.readArtifact(a4.uri)?.data.toString('utf8')).toBe('four');
      expect(storeA.listArtifacts()).toHaveLength(2);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('treats shutting down an already shut down simulator as done, and still reports other failures', async () => {
    const { SimctlBackend } = await import('../src/driver/simctl-backend.js');
    const backend = new SimctlBackend() as any;
    backend.runSimctl = async () => {
      throw Object.assign(new Error('simctl failed'), {
        stderr: 'An error was encountered processing the command (domain=com.apple.CoreSimulator.SimError, code=405):\nUnable to shutdown device in current state: Shutdown',
      });
    };
    await expect(backend.shutdown('UDID')).resolves.toBeUndefined();
    backend.runSimctl = async () => {
      throw Object.assign(new Error('simctl failed'), { stderr: 'Invalid device: UDID' });
    };
    await expect(backend.shutdown('UDID')).rejects.toThrow();
  });

  it('shares one boot between concurrent boot requests for the same simulator', async () => {
    const { SimctlBackend } = await import('../src/driver/simctl-backend.js');
    const backend = new SimctlBackend() as any;
    let boots = 0;
    backend.bootOnce = async (udid: string) => {
      boots++;
      await new Promise((r) => setTimeout(r, 20));
      return { udid, state: 'Booted' };
    };
    const [a, b] = await Promise.all([backend.boot('U1'), backend.boot('U1')]);
    expect(boots).toBe(1);
    expect(a).toBe(b);
    await backend.boot('U1'); // a later request boots again
    expect(boots).toBe(2);
  });
});
