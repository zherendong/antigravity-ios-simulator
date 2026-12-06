import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { PluginPrefs } from '../shared/types.js';

export interface StoredArtifact {
  id: string;
  kind: 'screenshots' | 'annotations';
  mimeType: string;
  filePath: string;
  uri: string;
  createdAt: string;
}

export class PluginStore {
  readonly dataDir: string;
  private readonly prefsPath: string;
  private readonly capturesDir: string;
  private readonly artifacts = new Map<string, StoredArtifact>();
  private readonly maxArtifacts = 20;

  constructor(dataDir?: string) {
    this.dataDir = dataDir || process.env.PLUGIN_DATA || path.join(os.tmpdir(), 'antigravity-ios-simulator');
    this.prefsPath = path.join(this.dataDir, 'prefs.json');
    this.capturesDir = path.join(this.dataDir, 'captures');
    fs.mkdirSync(this.capturesDir, { recursive: true });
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
    kind: 'screenshots' | 'annotations',
    data: Buffer,
    mimeType: 'image/png' | 'image/jpeg' | 'image/bmp' = 'image/png',
  ): StoredArtifact {
    const ext = mimeType === 'image/jpeg' ? 'jpg' : mimeType === 'image/bmp' ? 'bmp' : 'png';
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
