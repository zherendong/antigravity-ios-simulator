import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const pluginsDir = path.join(os.homedir(), '.gemini', 'config', 'plugins');
const targetPath = path.join(pluginsDir, 'ios-simulator');

fs.mkdirSync(pluginsDir, { recursive: true });

if (fs.existsSync(targetPath)) {
  const stat = fs.lstatSync(targetPath);
  if (stat.isSymbolicLink() && fs.readlinkSync(targetPath) === repoRoot) {
    console.log(`Already linked: ${targetPath} -> ${repoRoot}`);
    process.exit(0);
  }
  fs.rmSync(targetPath, { recursive: true, force: true });
}

fs.symlinkSync(repoRoot, targetPath, 'dir');
console.log(`Installed symlink: ${targetPath} -> ${repoRoot}`);
console.log('Open Antigravity side pane "+" menu -> "iOS Simulator".');
