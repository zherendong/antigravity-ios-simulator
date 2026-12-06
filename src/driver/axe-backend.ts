import { spawn } from 'node:child_process';
import type { AxNode, BackendCapabilities, FramePayload, HardwareButton } from '../shared/types.js';
import type { FrameStreamHandle } from './backend.js';
import { LengthPrefixedFrameParser } from './axe-framing.js';
import { AxeSessionPool } from './axe-session.js';
import { SimctlBackend } from './simctl-backend.js';

function quoteArg(text: string): string {
  return JSON.stringify(text);
}

function normalizeAxeNode(raw: any): AxNode {
  const frame = raw?.frame ?? raw?.AXFrame ?? { x: 0, y: 0, width: 0, height: 0 };
  const childrenRaw = Array.isArray(raw?.children) ? raw.children : [];
  return {
    type: String(raw?.type || raw?.role || raw?.AXRole || 'Other'),
    label: raw?.AXLabel ?? raw?.label ?? raw?.title ?? undefined,
    identifier: raw?.AXUniqueId ?? raw?.identifier ?? raw?.AXIdentifier ?? undefined,
    value: raw?.AXValue != null ? String(raw.AXValue) : raw?.value != null ? String(raw.value) : undefined,
    enabled: raw?.enabled !== undefined ? Boolean(raw.enabled) : true,
    hidden: Boolean(raw?.hidden),
    traits: Array.isArray(raw?.traits) ? raw.traits.map(String) : undefined,
    frame: {
      x: Number(frame.x ?? 0),
      y: Number(frame.y ?? 0),
      width: Number(frame.width ?? 0),
      height: Number(frame.height ?? 0),
    },
    children: childrenRaw.map(normalizeAxeNode),
  };
}

export class AxeBackend extends SimctlBackend {
  override readonly capabilities: BackendCapabilities = {
    kind: 'axe',
    label: 'Interactive (AXe)',
    liveStream: true,
    interactiveInput: true,
    accessibilityTree: true,
    logs: true,
    lifecycle: true,
  };

  private readonly pool: AxeSessionPool;
  private readonly streamStops = new Set<() => void>();

  constructor(private readonly axeBin: string) {
    super();
    this.pool = new AxeSessionPool(axeBin);
  }

  override startFrameStream(
    udid: string,
    onFrame: (frame: FramePayload) => void,
    onError: (err: Error) => void,
  ): FrameStreamHandle {
    let stopped = false;
    let seq = 0;
    const child = spawn(this.axeBin, ['stream-video', '--udid', udid, '--fps', '24', '--format', 'raw'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const parser = new LengthPrefixedFrameParser((jpeg) => {
      if (stopped) return;
      seq++;
      onFrame({ seq, mimeType: 'image/jpeg', width: 0, height: 0, data: jpeg });
    });

    child.stdout.on('data', (chunk: Buffer) => {
      try {
        parser.push(chunk);
      } catch (err: any) {
        onError(err instanceof Error ? err : new Error(String(err)));
        parser.reset();
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      const msg = chunk.toString('utf8').trim();
      if (msg && !stopped) {
        onError(new Error(`axe stream-video: ${msg}`));
      }
    });

    const stop = () => {
      stopped = true;
      try { child.kill('SIGTERM'); } catch {}
      this.streamStops.delete(stop);
    };
    this.streamStops.add(stop);
    return { stop };
  }

  override async tap(udid: string, x: number, y: number): Promise<void> {
    await this.pool.send(udid, `tap -x ${Math.round(x)} -y ${Math.round(y)}`);
  }

  override async swipe(
    udid: string,
    fromX: number,
    fromY: number,
    toX: number,
    toY: number,
    durationMs = 250,
  ): Promise<void> {
    const durSec = Math.max(0.035, durationMs / 1000).toFixed(3);
    await this.pool.send(
      udid,
      `swipe --start-x ${Math.round(fromX)} --start-y ${Math.round(fromY)} --end-x ${Math.round(toX)} --end-y ${Math.round(toY)} --duration ${durSec}`,
    );
  }

  override async typeText(udid: string, text: string): Promise<void> {
    await this.pool.send(udid, `type ${quoteArg(text)}`);
  }

  override async pressKey(udid: string, key: string): Promise<void> {
    await this.pool.send(udid, `key ${quoteArg(key)}`);
  }

  override async pressButton(udid: string, button: HardwareButton): Promise<void> {
    const map: Record<HardwareButton, string> = {
      home: 'home',
      lock: 'lock',
      siri: 'siri',
      volume_up: 'volume-up',
      volume_down: 'volume-down',
    };
    await this.pool.send(udid, `button ${map[button]}`);
  }

  override async describeUi(udid: string): Promise<AxNode> {
    const res = await this.pool.send(udid, 'describe-ui');
    if (Array.isArray(res) && res.length > 0) {
      return normalizeAxeNode(res[0]);
    }
    if (res && typeof res === 'object' && 'result' in res) {
      const inner = (res as any).result;
      return normalizeAxeNode(Array.isArray(inner) ? inner[0] : inner);
    }
    return normalizeAxeNode(res);
  }

  override async shutdown(udid: string): Promise<void> {
    this.pool.closeDevice(udid);
    await super.shutdown(udid);
  }

  override dispose(): void {
    for (const stop of [...this.streamStops]) stop();
    this.pool.dispose();
    super.dispose();
  }
}
