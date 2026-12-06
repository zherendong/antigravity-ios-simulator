/**
 * Incremental parser for length-prefixed binary frames emitted by
 * `axe stream-video --format raw`:
 *   [4-byte big-endian uint32 payload length][JPEG bytes]
 *
 * Handles arbitrary chunk boundaries (partial headers, split payloads,
 * multiple coalesced frames in one chunk) and enforces a safety cap.
 */
export class LengthPrefixedFrameParser {
  private buffer: Buffer = Buffer.alloc(0);
  private readonly maxFrameBytes: number;
  private readonly onFrame: (payload: Buffer) => void;

  constructor(onFrame: (payload: Buffer) => void, maxFrameBytes = 10 * 1024 * 1024) {
    this.onFrame = onFrame;
    this.maxFrameBytes = maxFrameBytes;
  }

  push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);

    let offset = 0;
    while (this.buffer.length - offset >= 4) {
      const length = this.buffer.readUInt32BE(offset);
      if (length === 0 || length > this.maxFrameBytes) {
        this.buffer = Buffer.alloc(0);
        throw new Error(`Invalid raw frame length: ${length}`);
      }
      if (this.buffer.length - offset < 4 + length) {
        break;
      }
      const frame = Buffer.from(this.buffer.subarray(offset + 4, offset + 4 + length));
      offset += 4 + length;
      this.onFrame(frame);
    }

    if (offset > 0) {
      this.buffer = offset >= this.buffer.length ? Buffer.alloc(0) : Buffer.from(this.buffer.subarray(offset));
    }
  }

  reset(): void {
    this.buffer = Buffer.alloc(0);
  }
}
