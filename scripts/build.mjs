import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

// 1. Build MCP Server (Node ESM)
await esbuild.build({
  entryPoints: [path.join(root, 'src', 'server', 'index.ts')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: ['node20'],
  outfile: path.join(root, 'dist', 'server', 'index.js'),
  packages: 'external',
  sourcemap: true,
});

// 2. Build single-file MCP App UI HTML
const uiResult = await esbuild.build({
  entryPoints: [path.join(root, 'src', 'ui', 'main.ts')],
  bundle: true,
  platform: 'browser',
  format: 'iife',
  target: ['chrome120'],
  write: false,
  minify: true,
});

const template = fs.readFileSync(path.join(root, 'src', 'ui', 'template.html'), 'utf8');
const html = template.replace('/*__INLINE_SCRIPT__*/', () => uiResult.outputFiles[0].text);

fs.mkdirSync(path.join(root, 'dist', 'ui'), { recursive: true });
const outHtml = path.join(root, 'dist', 'ui', 'app.html');
fs.writeFileSync(outHtml, html, 'utf8');

console.log(`Built server -> dist/server/index.js`);
console.log(`Built UI     -> dist/ui/app.html (${(Buffer.byteLength(html) / 1024).toFixed(1)} KB)`);
