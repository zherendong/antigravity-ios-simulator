import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { VideoChunk, VideoConfig } from '../shared/types.js';
import type { VideoStreamCallbacks, VideoStreamHandle } from './backend.js';

/**
 * Incremental parser for the stdout of `native/sim-stream` (see the protocol comment in sim-stream.m):
 *   [1-byte type][4-byte big-endian length][payload]
 *   type 1: JSON video config; type 2: [flags][8-byte BE timestamp µs][AVCC access unit]
 * Unknown types are skipped so the helper can add messages without breaking older servers.
 */
export class SimStreamParser {
  private buffer: Buffer = Buffer.alloc(0);

  constructor(
    private readonly onConfig: (config: VideoConfig) => void,
    private readonly onChunk: (chunk: VideoChunk) => void,
    private readonly maxMessageBytes = 16 * 1024 * 1024,
  ) {}

  push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    let offset = 0;
    while (this.buffer.length - offset >= 5) {
      const type = this.buffer[offset];
      const length = this.buffer.readUInt32BE(offset + 1);
      if (length > this.maxMessageBytes) {
        this.buffer = Buffer.alloc(0);
        throw new Error(`sim-stream message too large (${length} bytes)`);
      }
      if (this.buffer.length - offset < 5 + length) break;
      const payload = this.buffer.subarray(offset + 5, offset + 5 + length);
      offset += 5 + length;
      if (type === 1) {
        const config = JSON.parse(payload.toString('utf8')) as VideoConfig;
        if (typeof config.codec !== 'string' || typeof config.description !== 'string') {
          throw new Error('sim-stream sent an invalid video config');
        }
        this.onConfig(config);
      } else if (type === 2) {
        if (length < 9) throw new Error('sim-stream sent a truncated video frame');
        this.onChunk({
          key: (payload[0] & 1) === 1,
          timestampUs: Number(payload.readBigUInt64BE(1)),
          data: Buffer.from(payload.subarray(9)),
        });
      }
    }
    if (offset > 0) {
      this.buffer = offset >= this.buffer.length ? Buffer.alloc(0) : Buffer.from(this.buffer.subarray(offset));
    }
  }
}

/** The helper is built next to the bundled server: dist/server/index.js -> dist/bin/sim-stream. */
export function findSimStreamBinary(): string | null {
  if (process.platform !== 'darwin') return null;
  const candidate = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'sim-stream');
  return fs.existsSync(candidate) ? candidate : null;
}

/** Spawns the helper for one simulator; it exits on its own when its stdin closes. */
export function startSimStream(
  binary: string,
  udid: string,
  developerDir: string | null,
  callbacks: VideoStreamCallbacks,
): VideoStreamHandle {
  const args = ['--udid', udid];
  if (developerDir) args.push('--developer-dir', developerDir);
  const child = spawn(binary, args, { stdio: ['pipe', 'pipe', 'pipe'] });
  let ended = false;
  let stderrTail = '';

  const fail = (err: Error) => {
    if (ended) return;
    ended = true;
    try { child.kill('SIGTERM'); } catch {}
    callbacks.onError(err);
  };

  const parser = new SimStreamParser(callbacks.onConfig, callbacks.onChunk);
  child.stdout.on('data', (chunk: Buffer) => {
    if (ended) return;
    try {
      parser.push(chunk);
    } catch (err: any) {
      fail(err instanceof Error ? err : new Error(String(err)));
    }
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2000);
  });
  child.stdin.on('error', () => {});
  child.on('error', (err) => fail(new Error(`sim-stream could not start: ${err.message}`)));
  child.on('exit', (code, signal) => {
    const lastLine = stderrTail.trim().split('\n').filter((l) => !l.startsWith('ready ')).pop() ?? '';
    fail(new Error(`sim-stream stopped (code=${code ?? 'null'}, signal=${signal ?? 'none'})${lastLine ? `: ${lastLine}` : ''}`));
  });

  // Throttle keyframe requests, but always honor the last one: a viewer that asked must get a keyframe.
  let lastRequestAt = 0;
  let pendingRequest: NodeJS.Timeout | null = null;
  const sendKeyframeRequest = () => {
    pendingRequest = null;
    lastRequestAt = Date.now();
    if (!ended) child.stdin.write('keyframe\n');
  };

  return {
    stop() {
      if (pendingRequest) clearTimeout(pendingRequest);
      if (ended) return;
      ended = true;
      try { child.stdin.end(); } catch {}
      try { child.kill('SIGTERM'); } catch {}
    },
    requestKeyframe() {
      if (ended || pendingRequest) return;
      const wait = lastRequestAt + 200 - Date.now();
      if (wait <= 0) sendKeyframeRequest();
      else pendingRequest = setTimeout(sendKeyframeRequest, wait);
    },
  };
}
