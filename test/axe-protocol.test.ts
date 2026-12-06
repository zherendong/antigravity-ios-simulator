import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  buildAxeTypeCommands,
  extractAxeUiTree,
  resolveAxeHidKeyCode,
} from '../src/driver/axe-backend.js';
import { AxeDeviceSession, type SpawnAxeFn } from '../src/driver/axe-session.js';

describe('AXe v2.2.0 protocol helpers', () => {
  it('consumes startup ready line before dispatching and resolving queued commands', async () => {
    const sentLines: string[] = [];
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

    stdin.on('data', (chunk: Buffer) => {
      const line = chunk.toString('utf8').trim();
      sentLines.push(line);
      if (line.startsWith('tap')) {
        stdout.write('{"success":true,"data":{"tapped":true}}\n');
      } else if (line === 'describe-ui') {
        stdout.write('{"success":true,"data":{"result":[{"type":"Button","AXLabel":"Go","frame":{"x":1,"y":2,"width":3,"height":4}}]}}\n');
      }
    });

    const spawnFn: SpawnAxeFn = () => {
      // Emit AXe startup ready message asynchronously right after spawn
      setTimeout(() => {
        stdout.write('{"status":"ready","udid":"TEST-UDID"}\n');
      }, 10);
      return child;
    };

    const session = new AxeDeviceSession('/opt/homebrew/bin/axe', 'TEST-UDID', { spawnFn });
    const p1 = session.send('tap -x 10 -y 20');
    const p2 = session.send('describe-ui');

    // Command must NOT be written until ready line arrives
    expect(sentLines).toEqual([]);

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(sentLines).toEqual(['tap -x 10 -y 20', 'describe-ui']);
    expect((r1 as any).data.tapped).toBe(true);
    const tree = extractAxeUiTree(r2);
    expect(tree.type).toBe('Button');
    expect(tree.label).toBe('Go');
    session.close();
  });

  it('unwraps AXe data.result envelopes and rejects failed envelopes', () => {
    const node = extractAxeUiTree({
      success: true,
      data: {
        result: [
          {
            type: 'Application',
            AXLabel: 'MyApp',
            frame: { x: 0, y: 0, width: 393, height: 852 },
            children: [
              { type: 'Button', AXUniqueId: 'ok_btn', AXLabel: 'OK', frame: { x: 10, y: 20, width: 80, height: 40 } },
            ],
          },
        ],
      },
    });
    expect(node.label).toBe('MyApp');
    expect(node.children?.[0]?.identifier).toBe('ok_btn');

    expect(() => extractAxeUiTree({ success: false, error: 'device disconnected' })).toThrow(/device disconnected/);
  });

  it('maps named keys to integer USB HID usage codes', () => {
    expect(resolveAxeHidKeyCode('Enter')).toBe(40);
    expect(resolveAxeHidKeyCode('Backspace')).toBe(42);
    expect(resolveAxeHidKeyCode('Tab')).toBe(43);
    expect(resolveAxeHidKeyCode('Escape')).toBe(41);
    expect(resolveAxeHidKeyCode('44')).toBe(44);
    expect(() => resolveAxeHidKeyCode('F25Unknown')).toThrow(/Unsupported key/);
  });

  it('preserves newlines, tabs, quotes, and rejects unsupported control chars in typeText', () => {
    expect(buildAxeTypeCommands("hello\nworld\tit's")).toEqual([
      "type 'hello'",
      'key 40',
      "type 'world'",
      'key 43',
      "type 'it'\\''s'",
    ]);
    expect(() => buildAxeTypeCommands('bad\x07bell')).toThrow(/Unsupported control character/);
  });
});
