// Builds the files the plugin runs from, all under dist/ (committed, because Antigravity installs plugins
// without a build step and runs them from a read-only folder):
//   dist/server/index.js            the MCP server with every dependency bundled (no node_modules needed)
//   dist/ui/app.html                the single-file pane
//   dist/build-info.json            version and build id; the launcher swaps servers when the build id changes
//   dist/THIRD_PARTY_LICENSES.txt   licenses of the bundled packages
// The native helpers are compiled on the user's Mac on first use (src/driver/native-helpers.ts).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const dist = path.join(root, 'dist');
const BUILD_ID_PLACEHOLDER = '__IOS_SIMULATOR_BUILD_ID__';

const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'plugin.json'), 'utf8'));
if (pkg.version !== manifest.version) {
  throw new Error(`package.json version ${pkg.version} and plugin.json version ${manifest.version} differ; bump both together.`);
}

// 1. MCP server: one ESM file. CommonJS dependencies (ws) need `require`, which ESM lacks.
const server = await esbuild.build({
  entryPoints: [path.join(root, 'src', 'server', 'index.ts')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: ['node20'],
  write: false,
  metafile: true,
  legalComments: 'none',
  external: ['bufferutil', 'utf-8-validate'],  // optional native speedups of ws, loaded only if installed
  banner: { js: "import { createRequire as __createRequire } from 'node:module';\nconst require = __createRequire(import.meta.url);" },
});
const serverJs = server.outputFiles[0].text;

// 2. Pane: a single HTML file with the script inlined
const ui = await esbuild.build({
  entryPoints: [path.join(root, 'src', 'ui', 'main.ts')],
  bundle: true,
  platform: 'browser',
  format: 'iife',
  target: ['chrome120'],
  write: false,
  minify: true,
  metafile: true,
  legalComments: 'none',
  define: { __BUILD_ID__: JSON.stringify(BUILD_ID_PLACEHOLDER) },
});
const template = fs.readFileSync(path.join(root, 'src', 'ui', 'template.html'), 'utf8');
const htmlWithPlaceholder = template.replace('/*__INLINE_SCRIPT__*/', () => ui.outputFiles[0].text);

// 3. Build id from the version and the content, so the same sources always give the same dist/, and a release
//    that only changes the version still counts as a new build for the launcher
const buildId = crypto
  .createHash('sha256')
  .update(pkg.version)
  .update(serverJs)
  .update(htmlWithPlaceholder)
  .digest('hex')
  .slice(0, 12);
const html = htmlWithPlaceholder.split(BUILD_ID_PLACEHOLDER).join(buildId);

// 4. Licenses of every bundled package
const packages = new Map();
for (const input of [...Object.keys(server.metafile.inputs), ...Object.keys(ui.metafile.inputs)]) {
  const m = /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(input);
  if (m) packages.set(m[1], path.join(root, input.slice(0, m.index + m[0].length)));
}
const licenseText = [...packages.entries()]
  .sort(([a], [b]) => a.localeCompare(b))
  .map(([name, dir]) => {
    const meta = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    const file = fs.readdirSync(dir).find((f) => /^(licen[cs]e|copying)(\.|$)/i.test(f));
    const text = file ? fs.readFileSync(path.join(dir, file), 'utf8').trim() : `License: ${meta.license ?? 'unknown'}`;
    return `${name}@${meta.version} (${meta.license ?? 'unknown'})\n\n${text}`;
  })
  .join(`\n\n${'-'.repeat(72)}\n\n`);

fs.rmSync(path.join(dist, 'server'), { recursive: true, force: true });
fs.rmSync(path.join(dist, 'ui'), { recursive: true, force: true });
fs.mkdirSync(path.join(dist, 'server'), { recursive: true });
fs.mkdirSync(path.join(dist, 'ui'), { recursive: true });
fs.writeFileSync(path.join(dist, 'server', 'index.js'), serverJs);
fs.writeFileSync(path.join(dist, 'ui', 'app.html'), html);
fs.writeFileSync(path.join(dist, 'build-info.json'), `${JSON.stringify({ version: pkg.version, buildId }, null, 2)}\n`);
fs.writeFileSync(
  path.join(dist, 'THIRD_PARTY_LICENSES.txt'),
  `Third-party packages bundled into dist/server/index.js and dist/ui/app.html.\n\n${licenseText}\n`,
);

console.log(`Built server -> dist/server/index.js (${(Buffer.byteLength(serverJs) / 1024).toFixed(0)} KB)`);
console.log(`Built UI     -> dist/ui/app.html (${(Buffer.byteLength(html) / 1024).toFixed(1)} KB)`);
console.log(`Build ${pkg.version} ${buildId}, ${packages.size} bundled packages`);
