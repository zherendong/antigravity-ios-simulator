import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** One of a simulator's built-in screens, as `xcrun devicectl device info displays` describes it. */
export interface SimScreen {
  /** The display's name ("LCD" for the main screen, "LCD-1" for a foldable's inner screen). */
  name: string;
  /** The main screen (a foldable's cover screen). */
  primary: boolean;
  /** Its backlight is on (also dimmed, as on the lock screen after a wake). While the hinge moves both screens are lit. */
  lit: boolean;
  /**
   * Marked active: while both screens are lit, the one the system shows its interface on. It moves to the other screen
   * about a second after the hinge stops, when the move calls for it; with only one screen lit it can lag behind (as
   * after a wake). Older Xcode versions may not report it.
   */
  active: boolean;
  /** How far the screen is turned clockwise from its panel's own orientation, in quarter turns (the inner screen of an open iPhone Duo is turned once). */
  quarterTurns: 0 | 1 | 2 | 3;
  /** The panel's size in pixels, in the panel's own orientation, and its points-to-pixels scale. */
  pixels: { width: number; height: number };
  scale: number;
  /** Xcode's frame artwork for this screen (a DeviceKit chrome identifier) and its shape (a framebuffer mask identifier). */
  chromeIdentifier?: string;
  maskIdentifier?: string;
}

const TURNS: Record<string, 0 | 1 | 2 | 3> = { rot0: 0, rot90: 1, rot180: 2, rot270: 3 };

/** The integrated screens in devicectl's JSON output (`-j`), main screen first; [] when it holds none. */
export function parseScreens(json: unknown): SimScreen[] {
  const displays = (json as any)?.result?.displays;
  if (!Array.isArray(displays)) return [];
  const screens: SimScreen[] = [];
  for (const d of displays) {
    if (!d || typeof d !== 'object' || !d.type || typeof d.type !== 'object' || !('integrated' in d.type)) continue;
    const [width, height] = Array.isArray(d.nativeSize) ? d.nativeSize.map(Number) : [0, 0];
    const scale = Number(d.pointScale);
    if (!(width > 0) || !(height > 0) || !(scale > 0) || typeof d.name !== 'string') continue;
    screens.push({
      name: d.name,
      primary: d.primary === true,
      lit: d.backlightState === 'activeOn' || d.backlightState === 'inactiveOn',
      active: d.active === true,
      quarterTurns: TURNS[String(d.currentOrientation)] ?? 0,
      pixels: { width, height },
      scale,
      chromeIdentifier: typeof d.chromeIdentifier === 'string' ? d.chromeIdentifier : undefined,
      maskIdentifier: typeof d.framebufferMaskIdentifier === 'string' ? d.framebufferMaskIdentifier : undefined,
    });
  }
  return screens.sort((a, b) => Number(b.primary) - Number(a.primary));
}

/**
 * Reads a booted simulator's screens with Apple's `devicectl` (part of Xcode; about a tenth of a second). Null when
 * devicectl is missing or fails.
 */
export async function readScreens(udid: string, developerDir: string | null): Promise<SimScreen[] | null> {
  try {
    const { stdout } = await execFileAsync('xcrun', ['devicectl', 'device', 'info', 'displays', '--device', udid, '-q', '-j', '-'], {
      timeout: 10_000,
      maxBuffer: 1024 * 1024,
      env: developerDir ? { ...process.env, DEVELOPER_DIR: developerDir } : process.env,
    });
    return parseScreens(JSON.parse(stdout));
  } catch {
    return null;
  }
}

/** The folder of Xcode's frame artwork for a DeviceKit chrome identifier, when Xcode has it. */
export function chromeFolder(identifier: string | undefined): string | undefined {
  if (!identifier) return undefined;
  const dir = `/Library/Developer/DeviceKit/Chrome/${identifier.split('.').pop()}.devicechrome/Contents/Resources`;
  return fs.existsSync(path.join(dir, 'chrome.json')) ? dir : undefined;
}

/** A screen's shape: the framebuffer mask PDF named by its identifier, kept next to the model's main-screen mask. */
export function maskFile(identifier: string | undefined, mainScreenMask: string | undefined): string | undefined {
  if (!identifier || !mainScreenMask) return undefined;
  const file = path.join(path.dirname(mainScreenMask), `${identifier}.pdf`);
  return fs.existsSync(file) ? file : undefined;
}
