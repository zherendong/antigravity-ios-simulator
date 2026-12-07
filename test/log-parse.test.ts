import { describe, expect, it } from 'vitest';
import { parseLogJsonLine } from '../src/driver/simctl-backend.js';
import { MockBackend } from '../src/driver/mock-backend.js';

const RUNTIME = '/private/var/run/com.apple.security.cryptexd/mnt/x/Contents/Resources/RuntimeRoot';
const DEVICE = '/Users/me/Library/Developer/CoreSimulator/Devices/9245B25D-76EC-4EA1-8E72-3CC65B2F6BDD';
const event = (fields: Record<string, unknown>) =>
  JSON.stringify({ eventType: 'logEvent', timestamp: '2026-12-06 21:08:26.406734-0800', messageType: 'Default', ...fields });

describe('parseLogJsonLine', () => {
  it('marks lines from apps installed on the simulator, and keeps their subsystem', () => {
    const line = event({
      processImagePath: `${DEVICE}/data/Containers/Bundle/Application/1A2B/MyApp.app/MyApp`,
      subsystem: 'com.example.myapp',
      category: 'network',
      messageType: 'Error',
      eventMessage: 'request failed\nstatus 500',
    });
    expect(parseLogJsonLine(line)).toEqual({
      ts: '2026-12-06 21:08:26.406',
      level: 'error',
      process: 'MyApp',
      message: '[com.example.myapp:network] request failed\nstatus 500',
      source: 'app',
    });
  });

  it('marks iOS processes as system', () => {
    const entry = parseLogJsonLine(event({ processImagePath: `${RUNTIME}/usr/sbin/cfprefsd`, eventMessage: "Couldn't open x.plist" }));
    expect(entry?.source).toBe('system');
    expect(entry?.process).toBe('cfprefsd');
    expect(entry?.message).toBe("Couldn't open x.plist");
  });

  it('ignores activity events, headers and broken lines', () => {
    expect(parseLogJsonLine(JSON.stringify({ eventType: 'activityCreateEvent', eventMessage: 'x' }))).toBeNull();
    expect(parseLogJsonLine('getpwuid_r did not find a match for uid 501')).toBeNull();
    expect(parseLogJsonLine('{"eventType":"logEvent",')).toBeNull();
  });
});

describe('MockBackend logs', () => {
  it('returns only the demo app unless system logs are asked for', async () => {
    const mock = new MockBackend();
    const udid = (await mock.listDevices())[0].udid;
    const appOnly = await mock.getRecentLogs(udid);
    const all = await mock.getRecentLogs(udid, { includeSystem: true });
    expect(appOnly.every((e) => e.source === 'app')).toBe(true);
    expect(all.some((e) => e.source === 'system')).toBe(true);
    expect(all.length).toBeGreaterThan(appOnly.length);
  });
});
