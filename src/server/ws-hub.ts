import crypto from 'node:crypto';
import http from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import type { FramePayload, HardwareButton, LogEntry } from '../shared/types.js';
import type { FrameStreamHandle } from '../driver/backend.js';
import type { BackendManager } from '../driver/manager.js';

const MIME_TAG: Record<FramePayload['mimeType'], number> = {
  'image/jpeg': 1,
  'image/png': 2,
  'image/bmp': 3,
};

export class SimulatorWsHub {
  readonly token = crypto.randomBytes(16).toString('hex');
  private readonly server: http.Server;
  private readonly wss: WebSocketServer;
  private readonly clients = new Set<WebSocket>();
  private frameHandle: FrameStreamHandle | null = null;
  private port = 0;

  constructor(private readonly manager: BackendManager) {
    this.server = http.createServer((req, res) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', '*');
      res.setHeader('Access-Control-Allow-Private-Network', 'true');

      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }

      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (url.pathname === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, clients: this.clients.size, activeUdid: this.manager.getActiveUdid() }));
        return;
      }

      res.writeHead(404);
      res.end('not found');
    });

    this.wss = new WebSocketServer({ noServer: true });

    this.server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (url.pathname !== '/ws' || url.searchParams.get('token') !== this.token) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.wss.emit('connection', ws, req);
      });
    });

    this.wss.on('connection', (ws) => this.handleConnection(ws));
  }

  async start(): Promise<number> {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        this.server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        this.server.off('error', onError);
        resolve();
      };
      this.server.once('error', onError);
      this.server.once('listening', onListening);
      this.server.listen(0, '127.0.0.1');
    });
    const addr = this.server.address();
    this.port = typeof addr === 'object' && addr ? addr.port : 0;
    return this.port;
  }

  getPort(): number {
    return this.port;
  }

  getWsUrl(): string | null {
    return this.port > 0 ? `ws://127.0.0.1:${this.port}/ws?token=${this.token}` : null;
  }

  getHttpUrl(): string | null {
    return this.port > 0 ? `http://127.0.0.1:${this.port}` : null;
  }

  getClientCount(): number {
    return this.clients.size;
  }

  restartStream(): void {
    this.stopFrameStream();
    this.manager.stopLogStream();
    if (this.clients.size > 0) {
      this.ensureFrameStream();
      const logUdid = this.manager.getActiveUdid();
      if (logUdid) {
        this.manager.ensureLogStream((entry) => this.broadcastLog(logUdid, entry));
      }
    }
  }

  broadcastJson(payload: unknown): void {
    const text = JSON.stringify(payload);
    for (const ws of this.clients) {
      if (ws.readyState === 1) {
        ws.send(text);
      }
    }
  }

  broadcastLog(udid: string, entry: LogEntry): void {
    this.broadcastJson({ type: 'log', udid, entry });
  }

  private handleConnection(ws: WebSocket): void {
    this.clients.add(ws);
    ws.send(
      JSON.stringify({
        type: 'hello',
        activeUdid: this.manager.getActiveUdid(),
        capabilities: this.manager.getBackend().capabilities,
      }),
    );

    this.ensureFrameStream();
    const logUdid = this.manager.getActiveUdid();
    if (logUdid) {
      this.manager.ensureLogStream((entry) => this.broadcastLog(logUdid, entry));
    }

    ws.on('message', async (raw, isBinary) => {
      if (isBinary) return;
      try {
        const msg = JSON.parse(raw.toString('utf8'));
        await this.handleClientCommand(ws, msg);
      } catch (err: any) {
        ws.send(JSON.stringify({ type: 'error', message: String(err?.message || err) }));
      }
    });

    ws.on('close', () => {
      this.clients.delete(ws);
      if (this.clients.size === 0) {
        this.stopFrameStream();
        this.manager.stopLogStream();
      }
    });
  }

  private async handleClientCommand(ws: WebSocket, msg: any): Promise<void> {
    const udid = this.manager.getActiveUdid();
    if (!udid) {
      ws.send(JSON.stringify({ type: 'ack', seq: msg.seq, ok: false, error: 'No active simulator' }));
      return;
    }

    // Reject stale manual input whose displayed frame belongs to a different simulator
    const expectedUdid = typeof msg.expectedUdid === 'string' ? msg.expectedUdid : '';
    if (!expectedUdid || expectedUdid !== udid) {
      ws.send(
        JSON.stringify({
          type: 'ack',
          seq: msg.seq,
          ok: false,
          stale: true,
          error: 'Ignored stale input while simulator screen updates.',
        }),
      );
      return;
    }

    const backend = this.manager.getBackend();
    try {
      if (msg.type === 'tap') {
        this.manager.coordinator.recordHumanStep({
          kind: 'tap',
          summary: `Tapped (${Math.round(msg.x)}, ${Math.round(msg.y)})`,
          x: Math.round(msg.x),
          y: Math.round(msg.y),
        });
        await backend.tap(udid, Number(msg.x), Number(msg.y));
      } else if (msg.type === 'swipe') {
        this.manager.coordinator.recordHumanStep({
          kind: 'swipe',
          summary: `Swiped (${Math.round(msg.fromX)},${Math.round(msg.fromY)}) -> (${Math.round(msg.toX)},${Math.round(msg.toY)})`,
        });
        await backend.swipe(
          udid,
          Number(msg.fromX),
          Number(msg.fromY),
          Number(msg.toX),
          Number(msg.toY),
          msg.durationMs ? Number(msg.durationMs) : 200,
        );
      } else if (msg.type === 'type') {
        this.manager.coordinator.recordHumanStep({
          kind: 'type',
          summary: `Typed ${String(msg.text).length} chars`,
        });
        await backend.typeText(udid, String(msg.text));
      } else if (msg.type === 'key') {
        this.manager.coordinator.recordHumanStep({
          kind: 'key',
          summary: `Pressed key ${msg.key}`,
        });
        await backend.pressKey(udid, String(msg.key));
      } else if (msg.type === 'button') {
        const button = String(msg.button) as HardwareButton;
        this.manager.coordinator.recordHumanStep({
          kind: 'button',
          summary: `Pressed ${button} button`,
        });
        await backend.pressButton(udid, button);
      }
      ws.send(JSON.stringify({ type: 'ack', seq: msg.seq, ok: true, clientTs: msg.clientTs }));
    } catch (err: any) {
      ws.send(
        JSON.stringify({
          type: 'ack',
          seq: msg.seq,
          ok: false,
          clientTs: msg.clientTs,
          error: String(err?.message || err),
        }),
      );
    }
  }

  private ensureFrameStream(): void {
    if (this.frameHandle) return;
    const device = this.manager.getActiveDevice();
    if (!device || device.state !== 'Booted') return;

    const streamUdid = device.udid;
    const udidBytes = Buffer.from(streamUdid, 'utf8');

    this.frameHandle = this.manager.startFrameStream(
      (frame) => {
        if (this.manager.getActiveUdid() !== streamUdid) return;
        const tag = MIME_TAG[frame.mimeType] ?? 1;
        // Binary wire format: [1B mimeTag][1B udidLen][udid UTF-8][image bytes]
        const packet = Buffer.allocUnsafe(2 + udidBytes.length + frame.data.length);
        packet[0] = tag;
        packet[1] = udidBytes.length;
        udidBytes.copy(packet, 2);
        frame.data.copy(packet, 2 + udidBytes.length);

        // Skip a viewer that has not drained earlier frames: dropping keeps the picture current,
        // queueing more would only add lag.
        for (const ws of this.clients) {
          if (ws.readyState === 1 && ws.bufferedAmount < 512 * 1024) {
            ws.send(packet, { binary: true });
          }
        }
      },
      (err) => {
        this.broadcastJson({ type: 'stream_error', udid: streamUdid, message: err.message });
      },
    );
  }

  private stopFrameStream(): void {
    if (this.frameHandle) {
      this.frameHandle.stop();
      this.frameHandle = null;
    }
  }

  close(): void {
    this.stopFrameStream();
    for (const ws of this.clients) {
      try { ws.close(); } catch {}
    }
    this.clients.clear();
    try { this.wss.close(); } catch {}
    try { this.server.close(); } catch {}
  }
}
