import { spawnSync } from 'node:child_process';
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

// 3. Build the native H.264 screen stream helper (macOS only; the server falls back to AXe/simctl images without it)
if (process.platform === 'darwin') {
  const helperOut = path.join(root, 'dist', 'bin', 'sim-stream');
  fs.mkdirSync(path.dirname(helperOut), { recursive: true });
  const res = spawnSync(
    'xcrun',
    [
      'clang',
      '-fobjc-arc',
      '-O2',
      '-mmacosx-version-min=13.0',  // VTPixelRotationSession
      '-framework', 'Foundation',
      '-framework', 'IOSurface',
      '-framework', 'VideoToolbox',
      '-framework', 'CoreMedia',
      '-framework', 'CoreVideo',
      '-o', helperOut,
      path.join(root, 'native', 'sim-stream', 'sim-stream.m'),
    ],
    { encoding: 'utf8' },
  );
  if (res.status === 0) {
    console.log('Built helper -> dist/bin/sim-stream');
  } else {
    console.warn(
      `Skipped dist/bin/sim-stream (clang failed); live view will use AXe/simctl image frames.\n${res.stderr || res.error?.message || ''}`,
    );
  }

  // 4. Build the in-simulator touch helper: an iOS Simulator executable whose entitlements live in its
  //    __TEXT,__entitlements section (the server falls back to AXe input without it)
  const inputOut = path.join(root, 'dist', 'bin', 'sim-input');
  const arch = process.arch === 'x64' ? 'x86_64' : 'arm64';
  const inputSrc = path.join(root, 'native', 'sim-input');
  const built = spawnSync(
    'xcrun',
    [
      '--sdk', 'iphonesimulator', 'clang',
      '-target', `${arch}-apple-ios17.0-simulator`,
      '-fobjc-arc',
      '-O2',
      '-framework', 'Foundation',
      `-Wl,-sectcreate,__TEXT,__entitlements,${path.join(inputSrc, 'entitlements.plist')}`,
      '-o', inputOut,
      path.join(inputSrc, 'sim-input.m'),
    ],
    { encoding: 'utf8' },
  );
  const signed = built.status === 0 ? spawnSync('codesign', ['-s', '-', '-f', inputOut], { encoding: 'utf8' }) : null;
  if (built.status === 0 && signed?.status === 0) {
    console.log('Built helper -> dist/bin/sim-input');
  } else {
    console.warn(
      `Skipped dist/bin/sim-input (simulator build failed); touches will go through AXe.\n${built.stderr || signed?.stderr || built.error?.message || ''}`,
    );
  }
}
