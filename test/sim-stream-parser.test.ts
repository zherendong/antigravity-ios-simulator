import { describe, expect, it } from 'vitest';
import { SimStreamParser } from '../src/driver/sim-stream.js';
import type { VideoChunk, VideoConfig } from '../src/shared/types.js';

function message(type: number, payload: Buffer): Buffer {
  const head = Buffer.alloc(5);
  head[0] = type;
  head.writeUInt32BE(payload.length, 1);
  return Buffer.concat([head, payload]);
}

function frame(key: boolean, ts: number, body: number[]): Buffer {
  const head = Buffer.alloc(9);
  head[0] = key ? 1 : 0;
  head.writeBigUInt64BE(BigInt(ts), 1);
  return message(2, Buffer.concat([head, Buffer.from(body)]));
}

const config: VideoConfig = { codec: 'avc1.640033', width: 1320, height: 2868, description: 'AWQAM//h' };

describe('SimStreamParser', () => {
  it('parses config and frames across arbitrary chunk boundaries', () => {
    const configs: VideoConfig[] = [];
    const chunks: VideoChunk[] = [];
    const parser = new SimStreamParser((c) => configs.push(c), (c) => chunks.push(c));
    const stream = Buffer.concat([
      message(1, Buffer.from(JSON.stringify(config))),
      frame(true, 782185298518, [0, 0, 0, 2, 0x65, 0x88]),
      frame(false, 782185473916, [0, 0, 0, 1, 0x41]),
    ]);
    for (let i = 0; i < stream.length; i += 3) parser.push(stream.subarray(i, i + 3));

    expect(configs).toEqual([config]);
    expect(chunks.map((c) => [c.key, c.timestampUs, [...c.data]])).toEqual([
      [true, 782185298518, [0, 0, 0, 2, 0x65, 0x88]],
      [false, 782185473916, [0, 0, 0, 1, 0x41]],
    ]);
  });

  it('skips unknown message types', () => {
    const chunks: VideoChunk[] = [];
    const parser = new SimStreamParser(() => {}, (c) => chunks.push(c));
    parser.push(Buffer.concat([message(9, Buffer.from('future')), frame(true, 1, [1])]));
    expect(chunks).toHaveLength(1);
  });

  it('rejects oversized and truncated messages', () => {
    const parser = new SimStreamParser(() => {}, () => {}, 1024);
    const huge = Buffer.alloc(5);
    huge[0] = 2;
    huge.writeUInt32BE(4096, 1);
    expect(() => parser.push(huge)).toThrow(/too large/);
    expect(() => new SimStreamParser(() => {}, () => {}).push(message(2, Buffer.from([1, 2])))).toThrow(/truncated/);
  });
});
