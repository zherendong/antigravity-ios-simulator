import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const repo = path.resolve(__dirname, '..');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class Host {
  readonly messages: any[] = [];
  stderr = '';
  private nextId = 1;
  constructor(readonly proc: ChildProcessWithoutNullStreams) {
    let pending = '';
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk: string) => {
      pending += chunk;
      const lines = pending.split('\n');
      pending = lines.pop() ?? '';
      for (const line of lines) if (line.trim()) this.messages.push(JSON.parse(line));
    });
    proc.stderr.on('data', (chunk) => (this.stderr += String(chunk)));
  }

  send(message: object): void {
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  }

  async waitFor(match: (m: any) => boolean, timeoutMs = 8000): Promise<any> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = this.messages.find(match);
      if (found) return found;
      if (Date.now() > deadline) throw new Error(`timed out; got ${JSON.stringify(this.messages)}\n${this.stderr}`);
      await sleep(20);
    }
  }

  request(method: string, params: object): Promise<any> {
    const id = this.nextId++;
    this.send({ id, method, params });
    return this.waitFor((m) => m.id === id && !m.method);
  }

  call(name: string, args: object = {}): Promise<any> {
    return this.request('tools/call', { name, arguments: args });
  }

  async initialize(): Promise<any> {
    const result = await this.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test-host', version: '1' } });
    this.send({ method: 'notifications/initialized' });
    return result;
  }
}

let dir = '';
let host: Host | null = null;

function writeBuild(buildId: string) {
  fs.writeFileSync(path.join(dir, 'build-info.json'), JSON.stringify({ version: '0.1.0', buildId }));
}

function startLauncher(): Host {
  const proc = spawn(process.execPath, [path.join(repo, 'scripts', 'launch.mjs'), '--data-dir=unused'], {
    env: {
      ...process.env,
      IOS_SIMULATOR_SERVER: path.join(repo, 'test', 'fixtures', 'fake-mcp-server.mjs'),
      IOS_SIMULATOR_BUILD_INFO: path.join(dir, 'build-info.json'),
      IOS_SIMULATOR_POLL_MS: '50',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  host = new Host(proc);
  return host;
}

describe('launcher', () => {
  afterEach(() => {
    host?.proc.kill('SIGKILL');
    host = null;
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  function setup(): Host {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-test-'));
    writeBuild('build-1');
    return startLauncher();
  }

  it('passes the handshake and requests through to the server', async () => {
    const h = setup();
    const init = await h.initialize();
    expect(init.result.serverInfo.version).toBe('build-1');
    const who = await h.call('whoami');
    expect(who.result).toMatchObject({ build: 'build-1', initializeCount: 1, clientName: 'test-host' });
  });

  it('swaps in a new build, replays the handshake, and tells the host that tools changed', async () => {
    const h = setup();
    await h.initialize();
    const before = (await h.call('whoami')).result;
    writeBuild('build-2');
    await h.waitFor((m) => m.method === 'notifications/tools/list_changed');
    const after = (await h.call('whoami')).result;
    expect(after).toMatchObject({ build: 'build-2', initializeCount: 1, clientName: 'test-host' });
    expect(after.pid).not.toBe(before.pid);
    expect(h.messages.filter((m) => m.result?.serverInfo)).toHaveLength(1);  // the replayed result stays inside
  });

  it('lets a request in progress finish before swapping', async () => {
    const h = setup();
    await h.initialize();
    const slow = h.call('wait', { ms: 400 });
    await sleep(100);
    writeBuild('build-2');
    const answer = await slow;
    expect(answer.result?.waited).toBe(true);
    await h.waitFor((m) => m.method === 'notifications/tools/list_changed');
    expect((await h.call('whoami')).result.build).toBe('build-2');
  });

  it('delivers requests sent during a swap to the new server', async () => {
    const h = setup();
    await h.initialize();
    writeBuild('build-2');
    const deadline = Date.now() + 5000;
    while (!h.stderr.includes('swapping servers') && Date.now() < deadline) await sleep(5);
    const who = await h.call('whoami');
    expect(who.error).toBeUndefined();
    expect(who.result.build).toBe('build-2');
  });

  it('starts the server again when it exits, answering the request it dropped with an error', async () => {
    const h = setup();
    await h.initialize();
    const before = (await h.call('whoami')).result;
    const dropped = await h.call('crash');
    expect(dropped.error?.message).toMatch(/restarted/);
    const after = (await h.call('whoami')).result;
    expect(after.pid).not.toBe(before.pid);
    expect(after.initializeCount).toBe(1);
  });
});
