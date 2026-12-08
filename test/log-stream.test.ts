import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EnvStatus, LogEntry } from '../src/shared/types.js';

const readyEnv: EnvStatus = {
  state: 'ready',
  platform: 'darwin',
  xcodeInstalled: true,
  xcodePath: '/Applications/Xcode.app',
  developerDir: '/Applications/Xcode.app/Contents/Developer',
  iosRuntimesCount: 1,
  iosRuntimes: ['iOS 27.2'],
  axeInstalled: false,
  axePath: null,
  message: '',
  commands: {},
};
vi.mock('../src/driver/env-check.js', () => ({ probeEnvironment: () => readyEnv, probeEnvironmentAsync: async () => readyEnv }));
const { BackendManager } = await import('../src/driver/manager.js');

const ACTIVE = 'A';

/** A manager on a driver that notes the log streams it starts and stops, and lets a test write lines to them. */
function setup() {
  const streams: { udid: string; includeSystem: boolean; stopped: boolean; write: (entry: LogEntry) => void }[] = [];
  const reads: string[] = [];
  const backend = {
    startLogStream: (udid: string, onEntry: (entry: LogEntry) => void, options: { includeSystem?: boolean } = {}) => {
      const stream = { udid, includeSystem: options.includeSystem === true, stopped: false, write: onEntry };
      streams.push(stream);
      return { stop: () => void (stream.stopped = true) };
    },
    getRecentLogs: async (udid: string) => {
      reads.push(udid);
      return [];
    },
    dispose() {},
  };
  const manager = new BackendManager(false);
  (manager as any).activeBackend = backend;
  (manager as any).activeUdid = ACTIVE;
  return { manager, streams, reads, running: () => streams.filter((s) => !s.stopped) };
}

const line = (message: string): LogEntry => ({ ts: '', level: 'info', process: 'App', message, source: 'app' });

describe('BackendManager log stream', () => {
  afterEach(() => vi.useRealTimers());

  it("keeps an app-only stream for a few minutes after the agent reads the active simulator's logs", async () => {
    vi.useFakeTimers();
    const { manager, streams, reads, running } = setup();
    await manager.readLogs(ACTIVE, { limit: 10 });
    expect(reads).toEqual([ACTIVE]);
    expect(running().map((s) => [s.udid, s.includeSystem])).toEqual([[ACTIVE, false]]);

    await manager.readLogs('B');  // another simulator: read afresh, no stream for it
    expect(running()).toHaveLength(1);

    vi.advanceTimersByTime(4 * 60_000);
    await manager.readLogs(ACTIVE);  // a read keeps it longer
    vi.advanceTimersByTime(4 * 60_000);
    expect(running()).toHaveLength(1);
    vi.advanceTimersByTime(60_000 + 200);
    expect(running()).toHaveLength(0);
    expect(streams).toHaveLength(1);
    manager.dispose();
  });

  it('shares one stream between the panes and the agent', async () => {
    vi.useFakeTimers();
    const { manager, streams, running } = setup();
    const shown: string[] = [];
    manager.ensureLogStream((entry) => shown.push(entry.message));
    await manager.readLogs(ACTIVE);  // the panes' stream answers the agent too
    expect(streams).toHaveLength(1);
    running()[0].write(line('first'));
    expect(shown).toEqual(['first']);

    manager.stopLogStream();  // the panes close: the agent's recent read keeps it
    expect(running()).toHaveLength(1);
    running()[0].write(line('second'));
    expect(shown).toEqual(['first']);  // no pane to send it to

    manager.ensureLogStream((entry) => shown.push(entry.message), true);  // a pane shows system processes too
    expect(running().map((s) => s.includeSystem)).toEqual([true]);
    manager.stopLogStream();
    expect(running().map((s) => s.includeSystem)).toEqual([false]);  // back to the agent's apps-only stream
    vi.advanceTimersByTime(5 * 60_000 + 200);
    expect(running()).toHaveLength(0);
    manager.dispose();
  });
});
