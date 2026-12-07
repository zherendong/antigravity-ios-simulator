import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { formatAxTree } from '../src/shared/ax-format.js';
import {
  buildAxeTypeCommands,
  extractAxeUiTree,
  resolveAxeHidKeyCode,
} from '../src/driver/axe-backend.js';
import { AxeDeviceSession, formatAxeError, type SpawnAxeFn } from '../src/driver/axe-session.js';

function createFakeChild() {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdin = new PassThrough();
  const child = new EventEmitter() as any;
  child.stdin = stdin;
  child.stdout = stdout;
  child.stderr = stderr;
  child.killed = false;
  child.exitCode = null;
  child.kill = () => {
    child.killed = true;
    child.exitCode = 0;
  };
  return { child, stdin, stdout, stderr };
}

describe('AXe v2.2.0 protocol helpers', () => {
  it('consumes upstream data.result.ready envelope before dispatching queued commands', async () => {
    const sentLines: string[] = [];
    const { child, stdin, stdout } = createFakeChild();

    stdin.on('data', (chunk: Buffer) => {
      const line = chunk.toString('utf8').trim();
      sentLines.push(line);
      if (line.startsWith('tap')) {
        stdout.write('{"success":true,"data":{"tapped":true}}\n');
      } else if (line === 'describe-ui') {
        // Split multibyte UTF-8 ("应用") across two chunks to verify streaming StringDecoder
        const full = Buffer.from(
          '{"success":true,"data":{"result":[{"type":"Button","AXLabel":"应用","frame":{"x":1,"y":2,"width":3,"height":4}}]}}\n',
          'utf8',
        );
        const splitIdx = full.indexOf(Buffer.from('应用', 'utf8')) + 1;
        stdout.write(full.subarray(0, splitIdx));
        stdout.write(full.subarray(splitIdx));
      }
    });

    const spawnFn: SpawnAxeFn = () => {
      setTimeout(() => {
        // Exact AXe v2.2.0 ready envelope
        stdout.write('{"success":true,"data":{"result":{"ready":true,"udid":"TEST-UDID"}}}\n');
      }, 10);
      return child;
    };

    const session = new AxeDeviceSession('/opt/homebrew/bin/axe', 'TEST-UDID', { spawnFn });
    const p1 = session.send('tap -x 10 -y 20');
    const p2 = session.send('describe-ui');

    expect(sentLines).toEqual([]);

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(sentLines).toEqual(['tap -x 10 -y 20', 'describe-ui']);
    expect((r1 as any).data.tapped).toBe(true);
    const tree = extractAxeUiTree(r2);
    expect(tree.type).toBe('Button');
    expect(tree.label).toBe('应用');
    session.close();
  });

  it('starts a replacement axe serve only after the timed-out child has exited, and its late exit does not cancel the replacement', async () => {
    const events: string[] = [];
    let spawnCount = 0;
    const spawnFn: SpawnAxeFn = () => {
      spawnCount++;
      const n = spawnCount;
      events.push(`spawn ${n}`);
      const fake = createFakeChild();
      setTimeout(() => fake.stdout.write('{"success":true,"data":{"result":{"ready":true}}}\n'), 5);
      if (n === 1) {
        // SIGTERM is honored a little later, as a real process would; the first command never answers.
        fake.child.kill = () => {
          fake.child.killed = true;
          setTimeout(() => {
            events.push('exit 1');
            fake.child.exitCode = 143;
            fake.child.emit('exit', 143);
          }, 30);
        };
      } else {
        fake.stdin.on('data', () => setTimeout(() => fake.stdout.write('{"success":true,"data":{"ok":true}}\n'), 5));
      }
      return fake.child;
    };

    const session = new AxeDeviceSession('/opt/homebrew/bin/axe', 'TEST-UDID', { spawnFn });
    await expect(session.send('tap -x 1 -y 1', 35)).rejects.toThrow(/timed out/);
    const retryRes = await session.send('tap -x 2 -y 2', 500);
    expect((retryRes as any).data.ok).toBe(true);
    expect(events).toEqual(['spawn 1', 'exit 1', 'spawn 2']);
    session.close();
  });

  it('after an explicit close, the same session starts its next axe serve only once the old one has exited', async () => {
    const events: string[] = [];
    let spawnCount = 0;
    const spawnFn: SpawnAxeFn = () => {
      const n = ++spawnCount;
      events.push(`spawn ${n}`);
      const fake = createFakeChild();
      setTimeout(() => fake.stdout.write('{"success":true,"data":{"result":{"ready":true}}}\n'), 5);
      fake.stdin.on('data', () => setTimeout(() => fake.stdout.write('{"success":true,"data":{"ok":true}}\n'), 5));
      fake.child.kill = () => {
        fake.child.killed = true;
        setTimeout(() => {
          events.push(`exit ${n}`);
          fake.child.exitCode = 143;
          fake.child.emit('exit', 143);
        }, 30);
      };
      return fake.child;
    };
    const session = new AxeDeviceSession('/opt/homebrew/bin/axe', 'TEST-UDID', { spawnFn });
    await session.send('ping', 500);
    session.close(); // e.g. the simulator was shut down
    const res = await session.send('ping', 500);
    expect((res as any).data.ok).toBe(true);
    expect(events).toEqual(['spawn 1', 'exit 1', 'spawn 2']);
    session.close();
  });

  it('formats structured AXe error objects cleanly without [object Object]', () => {
    expect(
      formatAxeError({
        success: false,
        error: { code: 'ROTATION_UNCONFIRMED', message: 'Orientation did not change' },
      }),
    ).toBe('[ROTATION_UNCONFIRMED] Orientation did not change');

    expect(() =>
      extractAxeUiTree({
        success: false,
        error: { code: 'DEVICE_NOT_BOOTED', message: 'Simulator is shut down' },
      }),
    ).toThrow(/\[DEVICE_NOT_BOOTED\] Simulator is shut down/);
  });

  it('maps named keys to integer USB HID usage codes', () => {
    expect(resolveAxeHidKeyCode('Enter')).toBe(40);
    expect(resolveAxeHidKeyCode('Backspace')).toBe(42);
    expect(resolveAxeHidKeyCode('Tab')).toBe(43);
    expect(resolveAxeHidKeyCode('Escape')).toBe(41);
    expect(resolveAxeHidKeyCode('44')).toBe(44);
    expect(() => resolveAxeHidKeyCode('F25Unknown')).toThrow(/Unsupported key/);
  });

  it('uses -- terminator for option-looking text and preserves newlines/tabs/quotes', () => {
    expect(buildAxeTypeCommands('--udid')).toEqual(["type -- '--udid'"]);
    expect(buildAxeTypeCommands("hello\nworld\tit's")).toEqual([
      "type -- 'hello'",
      'key 40',
      "type -- 'world'",
      'key 43',
      "type -- 'it'\\''s'",
    ]);
    expect(() => buildAxeTypeCommands('bad\x07bell')).toThrow(/Unsupported control character/);
  });

  it('rejects incomplete JSON reply when AXe child exits with error code', async () => {
    const { child, stdin, stdout } = createFakeChild();
    stdin.on('data', () => {
      stdout.write('{"success":false,"error":{"code":"ERR"'); // truncated mid-envelope
      child.exitCode = 1;
      child.emit('exit', 1);
    });
    const spawnFn: SpawnAxeFn = () => {
      setTimeout(() => stdout.write('{"success":true,"data":{"result":{"ready":true}}}\n'), 5);
      return child;
    };
    const session = new AxeDeviceSession('/opt/homebrew/bin/axe', 'TEST-UDID', { spawnFn });
    await expect(session.send('tap -x 1 -y 1')).rejects.toThrow(/exited with code 1/);
    session.close();
  });

  it('dispatches already-queued command on fresh child right after active command times out', async () => {
    let spawnCount = 0;
    const spawnFn: SpawnAxeFn = () => {
      spawnCount++;
      const fake = createFakeChild();
      setTimeout(() => fake.stdout.write('{"success":true,"data":{"result":{"ready":true}}}\n'), 5);
      if (spawnCount === 2) {
        fake.stdin.on('data', () => {
          fake.stdout.write('{"success":true,"data":{"second":true}}\n');
        });
      }
      return fake.child;
    };
    const session = new AxeDeviceSession('/opt/homebrew/bin/axe', 'TEST-UDID', { spawnFn });
    const p1 = session.send('tap -x 1 -y 1', 35);
    const p2 = session.send('tap -x 2 -y 2', 500);
    await expect(p1).rejects.toThrow(/timed out/);
    await expect(p2).resolves.toMatchObject({ data: { second: true } });
    expect(spawnCount).toBe(2);
    session.close();
  });

  it('honors root-only maxDepth=0 even on multi-root AXe replies', () => {
    const tree = extractAxeUiTree({
      success: true,
      data: {
        result: [
          { type: 'Button', AXLabel: 'One', frame: { x: 0, y: 0, width: 50, height: 30 } },
          { type: 'Button', AXLabel: 'Two', frame: { x: 60, y: 0, width: 50, height: 30 } },
        ],
      },
    });
    const res = formatAxTree(tree, { maxDepth: 0 });
    expect(res.nodeCount).toBe(1);
    expect(res.depthPruned).toBe(true);
    expect(res.text).not.toContain('One');
  });

  it('rejects active and queued commands on explicit close without spawning a replacement child', async () => {
    let spawnCount = 0;
    const spawnFn: SpawnAxeFn = () => {
      spawnCount++;
      const fake = createFakeChild();
      setTimeout(() => fake.stdout.write('{"success":true,"data":{"result":{"ready":true}}}\n'), 5);
      return fake.child;
    };
    const session = new AxeDeviceSession('/opt/homebrew/bin/axe', 'TEST-UDID', { spawnFn });
    const p1 = session.send('describe-ui', 40);
    const p2 = session.send('tap -x 1 -y 1', 200);

    await new Promise((r) => setTimeout(r, 15));
    session.close();

    await expect(p1).rejects.toThrow(/session closed/);
    await expect(p2).rejects.toThrow(/session closed/);

    // Wait past p1's original timeout to confirm no second child is ever spawned
    await new Promise((r) => setTimeout(r, 60));
    expect(spawnCount).toBe(1);
  });
});
