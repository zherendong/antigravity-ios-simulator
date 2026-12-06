import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { PluginPrefs } from '../shared/types.js';

export type ArtifactKind = 'screenshots' | 'annotations' | 'logs';

export interface StoredArtifact {
  id: string;
  kind: ArtifactKind;
  mimeType: string;
  filePath: string;
  uri: string;
  createdAt: string;
}

function extToMime(ext: string): string {
  switch (ext.toLowerCase()) {
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'bmp':
      return 'image/bmp';
    case 'txt':
      return 'text/plain';
    default:
      return 'image/png';
  }
}

function mimeToExt(mimeType: string): string {
  if (mimeType === 'image/jpeg') return 'jpg';
  if (mimeType === 'image/bmp') return 'bmp';
  if (mimeType === 'text/plain') return 'txt';
  return 'png';
}

export class PluginStore {
  readonly dataDir: string;
  private readonly prefsPath: string;
  private readonly capturesDir: string;
  private readonly artifacts = new Map<string, StoredArtifact>();
  private readonly maxArtifacts: number;

  constructor(dataDir?: string, maxArtifacts = 20) {
    this.dataDir = dataDir || process.env.PLUGIN_DATA || path.join(os.tmpdir(), 'antigravity-ios-simulator');
    this.prefsPath = path.join(this.dataDir, 'prefs.json');
    this.capturesDir = path.join(this.dataDir, 'captures');
    this.maxArtifacts = maxArtifacts;
    fs.mkdirSync(this.capturesDir, { recursive: true });
    this.rebuildIndexFromDisk();
  }

  /** Rebuilds artifact lookup index from disk so sim:// links survive MCP restarts and honors retention cap. */
  private rebuildIndexFromDisk(): void {
    let entries: Array<{ name: string; filePath: string; mtimeMs: number }> = [];
    try {
      entries = fs
        .readdirSync(this.capturesDir)
        .map((name) => {
          const filePath = path.join(this.capturesDir, name);
          try {
            const st = fs.statSync(filePath);
            if (!st.isFile()) return null;
            return { name, filePath, mtimeMs: st.mtimeMs };
          } catch {
            return null;
          }
        })
        .filter((e): e is { name: string; filePath: string; mtimeMs: number } => e !== null)
        .sort((a, b) => a.mtimeMs - b.mtimeMs);
    } catch {
      return;
    }

    for (const entry of entries) {
      const m = entry.name.match(/^(screenshots|annotations|logs)-([a-z0-9-]+)\.([a-z0-9]+)$/i);
      if (!m) continue;
      const kind = m[1] as ArtifactKind;
      const id = m[2];
      const ext = m[3].toLowerCase();
      const uri = `sim://${kind}/${id}.${ext}`;
      this.artifacts.set(uri, {
        id,
        kind,
        mimeType: extToMime(ext),
        filePath: entry.filePath,
        uri,
        createdAt: new Date(entry.mtimeMs).toISOString(),
      });
    }
    this.evictOldArtifacts();
  }

  loadPrefs(): PluginPrefs {
    try {
      if (fs.existsSync(this.prefsPath)) {
        return JSON.parse(fs.readFileSync(this.prefsPath, 'utf8')) as PluginPrefs;
      }
    } catch {}
    return { zoom: 'fit', showBezel: true };
  }

  savePrefs(patch: Partial<PluginPrefs>): PluginPrefs {
    const merged: PluginPrefs = { ...this.loadPrefs(), ...patch };
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      fs.writeFileSync(this.prefsPath, JSON.stringify(merged, null, 2), 'utf8');
    } catch {}
    return merged;
  }

  saveArtifact(
    kind: ArtifactKind,
    data: Buffer,
    mimeType: 'image/png' | 'image/jpeg' | 'image/bmp' | 'text/plain' = 'image/png',
  ): StoredArtifact {
    const ext = mimeToExt(mimeType);
    const id = `${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
    const filename = `${kind}-${id}.${ext}`;
    const filePath = path.join(this.capturesDir, filename);
    fs.writeFileSync(filePath, data);

    const uri = `sim://${kind}/${id}.${ext}`;
    const artifact: StoredArtifact = {
      id,
      kind,
      mimeType,
      filePath,
      uri,
      createdAt: new Date().toISOString(),
    };
    this.artifacts.set(uri, artifact);
    this.evictOldArtifacts();
    return artifact;
  }

  readArtifact(uri: string): { mimeType: string; data: Buffer } | null {
    const item = this.artifacts.get(uri);
    if (!item || !fs.existsSync(item.filePath)) return null;
    return { mimeType: item.mimeType, data: fs.readFileSync(item.filePath) };
  }

  listArtifacts(): StoredArtifact[] {
    return [...this.artifacts.values()];
  }

  private evictOldArtifacts(): void {
    while (this.artifacts.size > this.maxArtifacts) {
      const oldestKey = this.artifacts.keys().next().value;
      if (!oldestKey) break;
      const item = this.artifacts.get(oldestKey);
      this.artifacts.delete(oldestKey);
      if (item) {
        try { fs.unlinkSync(item.filePath); } catch {}
      }
    }
  }
}
