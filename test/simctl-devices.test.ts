import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { InteractionCoordinator } from '../src/driver/lease.js';
import { inferScreenPoints, parseSimctlDevices } from '../src/driver/simctl-backend.js';
import { PluginStore } from '../src/server/store.js';

describe('simctl device metadata, lease loop, and store restart recovery', () => {
  it('discovers user-renamed iPhones via deviceTypeIdentifier and reports accurate iPhone 14 Pro points', () => {
    const simctlJson = JSON.stringify({
      devices: {
        'com.apple.CoreSimulator.SimRuntime.iOS-18-4': [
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
      },
    });

    const devices = parseSimctlDevices(simctlJson);
    expect(devices).toHaveLength(1);
    expect(devices[0].name).toBe('QA Device');
    expect(devices[0].screenPoints).toEqual({ width: 393, height: 852, scale: 3 });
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

  it('rebuilds artifact index across restarts and enforces retention limit on disk', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sim-store-test-'));
    try {
      const store1 = new PluginStore(tmpDir, 3);
      const a1 = store1.saveArtifact('screenshots', Buffer.from('one'), 'image/png');
      const a2 = store1.saveArtifact('annotations', Buffer.from('two'), 'image/png');
      const a3 = store1.saveArtifact('logs', Buffer.from('log-line'), 'text/plain');

      // Simulate restart with a fresh PluginStore instance (limit=2)
      const store2 = new PluginStore(tmpDir, 2);
      expect(store2.listArtifacts()).toHaveLength(2);
      expect(store2.readArtifact(a3.uri)?.data.toString('utf8')).toBe('log-line');
      expect(store2.readArtifact(a2.uri)?.data.toString('utf8')).toBe('two');
      // Oldest artifact evicted cleanly from disk on restart
      expect(store2.readArtifact(a1.uri)).toBeNull();
      expect(fs.existsSync(a1.filePath)).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
