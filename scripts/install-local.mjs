import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const pluginsDir = path.join(os.homedir(), '.gemini', 'config', 'plugins');
const targetPath = path.join(pluginsDir, 'ios-simulator');

fs.mkdirSync(pluginsDir, { recursive: true });

let existingStat = null;
try {
  existingStat = fs.lstatSync(targetPath);
} catch (err) {
  if (err?.code !== 'ENOENT') throw err;
}

if (existingStat) {
  if (!existingStat.isSymbolicLink()) {
    console.error(`Refusing to overwrite existing non-symlink path: ${targetPath}`);
    console.error('Move or back it up manually first, e.g.:');
    console.error(`  mv "${targetPath}" "${targetPath}.backup"`);
    process.exit(1);
  }
  const currentTarget = fs.readlinkSync(targetPath);
  if (path.resolve(path.dirname(targetPath), currentTarget) === repoRoot) {
    console.log(`Already linked: ${targetPath} -> ${repoRoot}`);
    process.exit(0);
  }
  fs.unlinkSync(targetPath);
}

fs.symlinkSync(repoRoot, targetPath, 'dir');
console.log(`Installed symlink: ${targetPath} -> ${repoRoot}`);
console.log('Open Antigravity App (v2.34.0+) side pane "+" menu -> "iOS Simulator".');
