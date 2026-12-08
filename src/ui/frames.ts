// The screen canvas and the newest frame of each screen: drawing them, and which frame the pane shows.

import type { FoldScreen } from '../shared/types.js';
import { isLandscape, clockwiseDegrees } from '../shared/orientation.js';
import type { UIKitOrientation } from '../shared/orientation.js';
import { $ } from './dom.js';
import { snapshot } from './session.js';
import { videoChannels } from './video.js';
import { fallbackTimer, transportGen, ws } from './transport.js';
import { applyZoom, currentScale, currentScreenBox, screenOrientation, updateScreenBoxSize } from './layout.js';
import { activeFold, fadeInNewScreen, paintModelScreen, paintedFaces, pendingScreen, shownScreen } from './fold.js';
import { checkScreenGeometry } from './inspect.js';

export const screenCanvas = $<HTMLCanvasElement>('screen');

// Display P3, so a wide-colour screen's picture keeps its colours (the video says which colours it carries).
export const screenCtx = screenCanvas.getContext('2d', { colorSpace: 'display-p3' })!;

let wsFramesInSec = 0;

let rendering = false;

let latestFrame: { gen: number; udid: string; blob: Blob } | null = null;

export let displayedFrameUdid: string | null = null;

export let displayedFrameSize: { width: number; height: number } | null = null;

/**
 * A frame at full size: shown at display resolution, and used for screenshots and annotations. Video frames come in
 * the panel's portrait layout; image frames (screenshots) come upright for the app and carry `turn`, the clockwise
 * degrees that put them in the panel's layout.
 */
interface ScreenFrame { source: VideoFrame | ImageBitmap; sourceWidth: number; sourceHeight: number; turn: number }

/** Which screen a frame shows: a foldable's video names its screen; image frames and a one-screen device's video do not. */
export type FrameKey = FoldScreen | 'main';

/** The newest frame of each screen. */
export const screenFrames = new Map<FrameKey, ScreenFrame>();

// --- Frame decoding (generation-guarded so closed transports cannot restore stale frames) ---
export async function drawImageFrame(gen: number, udid: string, blob: Blob) {
  latestFrame = { gen, udid, blob };
  if (rendering) return;
  rendering = true;
  while (latestFrame) {
    const next = latestFrame;
    latestFrame = null;
    if (next.gen !== transportGen || (snapshot?.activeUdid && next.udid !== snapshot.activeUdid)) {
      continue;
    }
    try {
      const bmp = await createImageBitmap(next.blob);
      if (next.gen !== transportGen || (snapshot?.activeUdid && next.udid !== snapshot.activeUdid)) {
        bmp.close();
        continue;
      }
      // Screenshots come upright for the app; the screen canvas holds the panel's portrait layout.
      const current = screenOrientation();
      const shown: UIKitOrientation = bmp.width > bmp.height ? (isLandscape(current) ? current : 3) : current === 2 ? 2 : 1;
      keepFrame('main', { source: bmp, sourceWidth: bmp.width, sourceHeight: bmp.height, turn: -clockwiseDegrees(shown) });
      const quarter = isLandscape(shown);
      notePaintedFrame(next.udid, quarter ? bmp.height : bmp.width, quarter ? bmp.width : bmp.height);
      drawLastFrame();
    } catch {}
  }
  rendering = false;
}

/** Keeps a screen's newest frame, closing the one it replaces. */
export function keepFrame(key: FrameKey, frame: ScreenFrame) {
  const previous = screenFrames.get(key);
  if (previous && previous.source !== frame.source) previous.source.close();
  screenFrames.set(key, frame);
}

/**
 * The frame of the screen drawn now: a foldable's own video frame of that screen, else an image frame (which does
 * not name its screen) once the pane is not switching screens ahead of the server.
 */
export function shownFrame(): ScreenFrame | null {
  const own = activeFold() ? screenFrames.get(shownScreen) : undefined;
  if (own) return own;
  const main = screenFrames.get('main');
  return main && !(activeFold() && pendingScreen) ? main : null;
}

/** The shown frame's size in the panel's portrait layout. */
export function shownFramePanelSize(): { width: number; height: number } | null {
  const frame = shownFrame();
  if (!frame) return null;
  const quarter = frame.turn % 180 !== 0;
  return quarter ? { width: frame.sourceHeight, height: frame.sourceWidth } : { width: frame.sourceWidth, height: frame.sourceHeight };
}

/** Draws `source` turned clockwise by `turn` degrees (a multiple of 90) so it fills a w x h canvas. */
export function drawTurned(ctx: CanvasRenderingContext2D, source: CanvasImageSource, turn: number, w: number, h: number) {
  ctx.save();
  ctx.translate(w / 2, h / 2);
  ctx.rotate((turn * Math.PI) / 180);
  const quarter = turn % 180 !== 0;
  const dw = quarter ? h : w;
  const dh = quarter ? w : h;
  ctx.drawImage(source, -dw / 2, -dh / 2, dw, dh);
  ctx.restore();
}

/** Drops every screen's frame (the device or the connection changed) and blanks the screen. */
export function clearFrames() {
  for (const frame of screenFrames.values()) frame.source.close();
  screenFrames.clear();
  paintedFaces.clear();
  screenCtx.clearRect(0, 0, screenCanvas.width, screenCanvas.height);
}

/**
 * Draws the shown frame into the screen canvas at the size it is actually shown (box size x zoom x device
 * pixel ratio) with high-quality smoothing. Letting the browser shrink a full-size canvas through CSS uses a
 * cheap filter that blurs and aliases text.
 */
export function drawLastFrame() {
  const frame = shownFrame();
  const panel = shownFramePanelSize();
  if (!frame || !panel) return;
  // The device may be turned, so the on-screen size comes from the box and zoom, not the rotated bounds.
  const dpr = window.devicePixelRatio || 1;
  const width = Math.min(panel.width, Math.round(currentScreenBox.width * currentScale * dpr));
  const height = Math.min(panel.height, Math.round(currentScreenBox.height * currentScale * dpr));
  if (screenCanvas.width !== width || screenCanvas.height !== height) {
    screenCanvas.width = width;
    screenCanvas.height = height;
  }
  screenCtx.imageSmoothingEnabled = true;
  screenCtx.imageSmoothingQuality = 'high';
  drawTurned(screenCtx, frame.source, frame.turn, width, height);
  fadeInNewScreen();
  paintModelScreen();
}

/** The frame on screen is gone (its transport or its device changed): input waits for the next one. */
export function forgetShownFrame(keepSize = false) {
  latestFrame = null;
  displayedFrameUdid = null;
  if (!keepSize) displayedFrameSize = null;
}

export function setDisplayedFrameUdid(udid: string | null) {
  displayedFrameUdid = udid;
}

export function setDisplayedFrameSize(size: { width: number; height: number } | null) {
  displayedFrameSize = size;
}

/** Shared bookkeeping after any frame (image or video) is painted to the screen canvas. */
export function notePaintedFrame(udid: string, width: number, height: number) {
  const frameSizeChanged = !displayedFrameSize || displayedFrameSize.width !== width || displayedFrameSize.height !== height;
  displayedFrameSize = { width, height };
  displayedFrameUdid = udid;
  if (frameSizeChanged) {
    updateScreenBoxSize();
    applyZoom();
    checkScreenGeometry();
  }
  wsFramesInSec++;
}

/** Starts the once-a-second frame rate badge. The pane's entry calls this once at start. */
export function installFrameRateBadge() {
  window.setInterval(() => {
    if ((ws && ws.readyState === WebSocket.OPEN) || fallbackTimer !== null) {
      $('fps-badge').textContent = `${wsFramesInSec} fps${videoChannels.size > 0 ? ' · H.264' : ''}`;
    }
    wsFramesInSec = 0;
  }, 1000);
}
