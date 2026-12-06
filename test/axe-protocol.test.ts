import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  buildAxeTypeCommands,
  extractAxeUiTree,
  isBenignAxeStreamStderr,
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

  it('prevents a timed-out child exiting late from cancelling its replacement child', async () => {
    let spawnCount = 0;
    let firstChild: any = null;

    const spawnFn: SpawnAxeFn = () => {
      spawnCount++;
      const fake = createFakeChild();
      if (spawnCount === 1) {
        firstChild = fake.child;
        // Override kill so exit fires asynchronously AFTER the replacement spawns
        fake.child.kill = () => {
          fake.child.killed = true;
        };
        setTimeout(() => fake.stdout.write('{"success":true,"data":{"result":{"ready":true}}}\n'), 5);
        // Never reply to first command -> forces timeout
      } else {
        setTimeout(() => fake.stdout.write('{"success":true,"data":{"result":{"ready":true}}}\n'), 5);
        fake.stdin.on('data', () => {
          setTimeout(() => {
            // Old child emits exit while replacement is active!
            firstChild.exitCode = 143;
            firstChild.emit('exit', 143);
            fake.stdout.write('{"success":true,"data":{"ok":true}}\n');
          }, 10);
        });
      }
      return fake.child;
    };

    const session = new AxeDeviceSession('/opt/homebrew/bin/axe', 'TEST-UDID', { spawnFn });
    await expect(session.send('tap -x 1 -y 1', 35)).rejects.toThrow(/timed out/);

    const retryRes = await session.send('tap -x 2 -y 2', 500);
    expect((retryRes as any).data.ok).toBe(true);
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

  it('filters benign AXe stream-video stderr progress while keeping real errors', () => {
    expect(isBenignAxeStreamStderr('Streaming 24.0 fps (120 frames sent)')).toBe(true);
    expect(isBenignAxeStreamStderr('Error: failed to attach framebuffer')).toBe(false);
  });
});
