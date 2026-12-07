import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** Where the native helpers ended up, or null for one that could not be built (its fallback is used). */
export interface NativeHelperPaths {
  simStream: string | null;
  simInput: string | null;
  simAx: string | null;
}

interface HelperRecipe {
  name: 'sim-stream' | 'sim-input' | 'sim-ax';
  sources: string[];
  /** Arguments after `xcrun`, ending with the output path. */
  compile: (output: string) => string[];
  sign: boolean;
}

/** The plugin folder: two levels up from both dist/server/index.js and src/driver/native-helpers.ts. */
export function pluginRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
}

function recipes(root: string): HelperRecipe[] {
  const arch = process.arch === 'x64' ? 'x86_64' : 'arm64';
  const stream = path.join(root, 'native', 'sim-stream', 'sim-stream.m');
  const input = path.join(root, 'native', 'sim-input', 'sim-input.m');
  const entitlements = path.join(root, 'native', 'sim-input', 'entitlements.plist');
  const ax = path.join(root, 'native', 'sim-ax', 'sim-ax.m');
  return [
    {
      name: 'sim-stream',
      sources: [stream],
      compile: (output) => [
        'clang', '-fobjc-arc', '-O2', '-mmacosx-version-min=12.0',
        '-framework', 'Foundation', '-framework', 'IOSurface', '-framework', 'VideoToolbox',
        '-framework', 'CoreMedia', '-framework', 'CoreVideo',
        '-o', output, stream,
      ],
      sign: false,
    },
    {
      // An iOS Simulator executable; its entitlements live in its __TEXT,__entitlements section.
      name: 'sim-input',
      sources: [input, entitlements],
      compile: (output) => [
        '--sdk', 'iphonesimulator', 'clang', '-target', `${arch}-apple-ios17.0-simulator`, '-fobjc-arc', '-O2',
        '-framework', 'Foundation', `-Wl,-sectcreate,__TEXT,__entitlements,${entitlements}`,
        '-o', output, input,
      ],
      sign: true,
    },
    {
      name: 'sim-ax',
      sources: [ax],
      compile: (output) => [
        'clang', '-fobjc-arc', '-O2', '-mmacosx-version-min=12.0',
        '-framework', 'Foundation', '-framework', 'AppKit', '-framework', 'CoreImage', '-framework', 'ImageIO',
        '-framework', 'IOSurface',
        '-o', output, ax,
      ],
      sign: false,
    },
  ];
}

/** Same sources and compiler arguments give the same folder, so a build is reused until the plugin updates. */
function recipeHash(recipe: HelperRecipe, root: string): string {
  const hash = crypto.createHash('sha256');
  for (const file of recipe.sources) hash.update(fs.readFileSync(file));
  hash.update(JSON.stringify(recipe.compile('OUT').map((arg) => arg.split(root).join('ROOT'))));
  return hash.digest('hex').slice(0, 16);
}

async function buildOne(recipe: HelperRecipe, root: string, binDir: string): Promise<{ path: string; folder: string }> {
  const folder = `${recipe.name}-${recipeHash(recipe, root)}`;
  const finalPath = path.join(binDir, folder, recipe.name);
  if (fs.existsSync(finalPath)) return { path: finalPath, folder };

  // Build into a private folder and rename it into place, so a half-written binary is never used.
  const temp = path.join(binDir, `.${folder}-${process.pid}-${Date.now()}`);
  fs.mkdirSync(temp, { recursive: true });
  try {
    const output = path.join(temp, recipe.name);
    await execFileAsync('xcrun', recipe.compile(output), { timeout: 120_000 });
    if (recipe.sign) await execFileAsync('codesign', ['-s', '-', '-f', output], { timeout: 30_000 });
    try {
      fs.renameSync(temp, path.join(binDir, folder));
    } catch (err) {
      if (!fs.existsSync(finalPath)) throw err;  // another server process finished the same build first
    }
    return { path: finalPath, folder };
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

/**
 * Compiles the native helpers from the plugin's sources into `<dataDir>/bin` on first use (the plugin folder
 * itself is read-only once installed). Uses the Mac's Xcode toolchain, which iOS simulators require anyway.
 * Builds left over from earlier plugin versions are removed.
 */
export async function prepareNativeHelpers(dataDir: string, root = pluginRoot()): Promise<NativeHelperPaths & { errors: string[] }> {
  const result: NativeHelperPaths & { errors: string[] } = { simStream: null, simInput: null, simAx: null, errors: [] };
  if (process.platform !== 'darwin') return result;
  const binDir = path.join(dataDir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const keep = new Set<string>();
  for (const recipe of recipes(root)) {
    try {
      const built = await buildOne(recipe, root, binDir);
      keep.add(built.folder);
      if (recipe.name === 'sim-stream') result.simStream = built.path;
      else if (recipe.name === 'sim-input') result.simInput = built.path;
      else result.simAx = built.path;
    } catch (err: any) {
      result.errors.push(`${recipe.name}: ${String(err?.stderr || err?.message || err).trim().slice(0, 2000)}`);
    }
  }
  // Builds of older sources would not match this server; temporary folders older than ten minutes are leftovers.
  for (const entry of fs.readdirSync(binDir)) {
    const full = path.join(binDir, entry);
    const leftover = entry.startsWith('.') && Date.now() - fs.statSync(full).mtimeMs > 10 * 60_000;
    if ((!entry.startsWith('.') && !keep.has(entry)) || leftover) fs.rmSync(full, { recursive: true, force: true });
  }
  return result;
}
