import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { DeviceFrame } from '../shared/types.js';
import type { DeviceTypeScreen } from './sim-ax.js';

const execFileAsync = promisify(execFile);

/** Frames are drawn at up to this many pixels per point, and at most this many pixels tall. */
const MAX_SCALE = 2;
const MAX_PIXELS = 2200;

const rendered = new Map<string, Promise<DeviceFrame | null>>();

function dataUrl(file: string): string {
  return `data:image/png;base64,${fs.readFileSync(file).toString('base64')}`;
}

async function renderOnce(binary: string, type: DeviceTypeScreen, cacheDir: string): Promise<DeviceFrame | null> {
  if (!type.chromePath) return null;
  const { width, height } = type.screenPoints;
  // The helper's path names its build, so new drawing code renders afresh.
  const key = crypto.createHash('sha256').update(`${binary}|${type.chromePath}|${type.screenMaskPath ?? ''}|${width}x${height}`).digest('hex').slice(0, 16);
  fs.mkdirSync(cacheDir, { recursive: true });
  const frameFile = path.join(cacheDir, `${key}.png`);
  const layoutFile = path.join(cacheDir, `${key}.json`);
  const maskFile = path.join(cacheDir, `${key}-mask.png`);

  if (!fs.existsSync(frameFile) || !fs.existsSync(layoutFile)) {
    // Size the picture for the pane: sharp at the largest zoom on a Retina display, without megapixel iPad frames.
    const scale = Math.min(MAX_SCALE, MAX_PIXELS / (height + 300));
    const { stdout } = await execFileAsync(binary, ['--render-chrome', type.chromePath, String(width), String(height), scale.toFixed(3), frameFile], { timeout: 20_000 });
    const layout = JSON.parse(stdout.trim().split('\n').pop() ?? '{}');
    if (typeof layout.width !== 'number' || typeof layout.screenX !== 'number') return null;
    fs.writeFileSync(layoutFile, JSON.stringify(layout));
  }
  if (type.screenMaskPath && !fs.existsSync(maskFile)) {
    const scale = Math.min(MAX_SCALE, MAX_PIXELS / height);  // the mask's page is the screen in points
    await execFileAsync(binary, ['--render-pdf', type.screenMaskPath, scale.toFixed(3), maskFile], { timeout: 20_000 }).catch(() => {});
  }
  const layout = JSON.parse(fs.readFileSync(layoutFile, 'utf8'));
  return {
    image: dataUrl(frameFile),
    width: layout.width,
    height: layout.height,
    screenX: layout.screenX,
    screenY: layout.screenY,
    screenWidth: layout.screenWidth,
    screenHeight: layout.screenHeight,
    screenMask: fs.existsSync(maskFile) ? dataUrl(maskFile) : undefined,
  };
}

/**
 * A simulator model's frame drawn from Xcode's DeviceKit artwork around its screen, with the screen's shape, as the
 * pane shows it. Rendered once per model and kept on disk; null when Xcode has no artwork for the model.
 */
export function renderDeviceFrame(binary: string, type: DeviceTypeScreen, cacheDir: string): Promise<DeviceFrame | null> {
  const key = `${binary}|${type.chromePath}|${type.screenPoints.width}x${type.screenPoints.height}`;
  let frame = rendered.get(key);
  if (!frame) {
    frame = renderOnce(binary, type, cacheDir).catch(() => null);
    rendered.set(key, frame);
  }
  return frame;
}
