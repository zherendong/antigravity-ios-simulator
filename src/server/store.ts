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

const ARTIFACT_FILE_RE = /^(screenshots|annotations|logs)-([a-z0-9-]+)\.([a-z0-9]+)$/i;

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
  private readonly capturesRealDir: string;
  private readonly maxArtifacts: number;
  private saveSeq = 0;

  constructor(dataDir?: string, maxArtifacts = 20) {
    this.dataDir = dataDir || process.env.PLUGIN_DATA || path.join(os.tmpdir(), 'antigravity-ios-simulator');
    this.prefsPath = path.join(this.dataDir, 'prefs.json');
    this.capturesDir = path.join(this.dataDir, 'captures');
    this.maxArtifacts = maxArtifacts;
    fs.mkdirSync(this.capturesDir, { recursive: true });
    this.capturesRealDir = fs.realpathSync(this.capturesDir);
    this.enforceRetention();
  }

  /**
   * Scans capturesDir using lstatSync (never following symlinks) and sorts
   * deterministically by (mtimeMs, filename) so multiple server instances sharing
   * PLUGIN_DATA stay consistent and tied timestamps never evict newer files.
   */
  private scanRegularArtifacts(): Array<StoredArtifact & { name: string; mtimeMs: number }> {
    let names: string[];
    try {
      names = fs.readdirSync(this.capturesDir);
    } catch {
      return [];
    }

    const items: Array<StoredArtifact & { name: string; mtimeMs: number }> = [];
    for (const name of names) {
      const m = name.match(ARTIFACT_FILE_RE);
      if (!m) continue;
      const filePath = path.join(this.capturesDir, name);
      try {
        const st = fs.lstatSync(filePath);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        const real = fs.realpathSync(filePath);
        if (!real.startsWith(`${this.capturesRealDir}${path.sep}`)) continue;
        const kind = m[1].toLowerCase() as ArtifactKind;
        const id = m[2];
        const ext = m[3].toLowerCase();
        items.push({
          id,
          kind,
          mimeType: extToMime(ext),
          filePath: real,
          uri: `sim://${kind}/${id}.${ext}`,
          createdAt: new Date(st.mtimeMs).toISOString(),
          name,
          mtimeMs: st.mtimeMs,
        });
      } catch {
        continue;
      }
    }

    // Sort by (mtimeMs, id) — id starts with zero-padded timestamp + seq so creation order beats kind name
    items.sort((a, b) => a.mtimeMs - b.mtimeMs || a.id.localeCompare(b.id));
    return items;
  }

  private enforceRetention(): void {
    const items = this.scanRegularArtifacts();
    const excess = items.length - this.maxArtifacts;
    for (let i = 0; i < excess; i++) {
      try {
        fs.unlinkSync(items[i].filePath);
      } catch {}
    }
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
    this.saveSeq = (this.saveSeq + 1) % 10000;
    const tsPart = Date.now().toString(36).padStart(9, '0');
    const seqPart = String(this.saveSeq).padStart(4, '0');
    const randPart = crypto.randomBytes(2).toString('hex');
    const id = `${tsPart}-${seqPart}-${randPart}`;
    const filename = `${kind}-${id}.${ext}`;
    const filePath = path.join(this.capturesDir, filename);
    fs.writeFileSync(filePath, data);

    this.enforceRetention();

    return {
      id,
      kind,
      mimeType,
      filePath,
      uri: `sim://${kind}/${id}.${ext}`,
      createdAt: new Date().toISOString(),
    };
  }

  readArtifact(uri: string): { mimeType: string; data: Buffer } | null {
    const m = uri.match(/^sim:\/\/(screenshots|annotations|logs)\/([a-z0-9-]+)\.([a-z0-9]+)$/i);
    if (!m) return null;
    const kind = m[1].toLowerCase();
    const id = m[2];
    const ext = m[3].toLowerCase();
    const filePath = path.join(this.capturesRealDir, `${kind}-${id}.${ext}`);
    const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
    let fd: number | null = null;
    try {
      fd = fs.openSync(filePath, openFlags);
      const st = fs.fstatSync(fd);
      if (!st.isFile()) return null;
      return { mimeType: extToMime(ext), data: fs.readFileSync(fd) };
    } catch {
      return null;
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch {}
      }
    }
  }

  listArtifacts(): StoredArtifact[] {
    return this.scanRegularArtifacts().map(({ name: _n, mtimeMs: _m, ...artifact }) => artifact);
  }
}
