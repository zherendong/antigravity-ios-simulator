import { describe, expect, it } from 'vitest';
import { LengthPrefixedFrameParser } from '../src/driver/axe-framing.js';

function packFrame(payload: Buffer): Buffer {
  const header = Buffer.alloc(4);
  header.writeUInt32BE(payload.length, 0);
  return Buffer.concat([header, payload]);
}

describe('LengthPrefixedFrameParser', () => {
  it('parses split headers, partial payloads, and coalesced frames', () => {
    const received: string[] = [];
    const parser = new LengthPrefixedFrameParser((buf) => received.push(buf.toString('utf8')));

    const stream = Buffer.concat([
      packFrame(Buffer.from('frame-one')),
      packFrame(Buffer.from('frame-two-longer')),
      packFrame(Buffer.from('three')),
    ]);

    // Feed 2 bytes at a time to stress header + payload splits
    for (let i = 0; i < stream.length; i += 2) {
      parser.push(stream.subarray(i, i + 2));
    }

    expect(received).toEqual(['frame-one', 'frame-two-longer', 'three']);
  });

  it('throws on zero-length or oversized frames', () => {
    const parser = new LengthPrefixedFrameParser(() => {}, 100);
    const badHeader = Buffer.alloc(4);
    badHeader.writeUInt32BE(999, 0);
    expect(() => parser.push(badHeader)).toThrow(/Invalid raw frame length/);
  });
});
