// The device's size, zoom and rotation in the pane, its frame artwork, and what the server is told about them.

import { isLandscape, clockwiseDegrees, turnDevice, isUIKitOrientation } from '../shared/orientation.js';
import type { UIKitOrientation } from '../shared/orientation.js';
import type { FoldScreen, DeviceFrame, DeviceInfo } from '../shared/types.js';
import { $ } from './dom.js';
import { app } from './host.js';
import { runControl, snapshot } from './session.js';
import { displayedFrameSize, displayedFrameUdid, drawLastFrame, screenCanvas } from './frames.js';
import { serverSupportsViewScale, ws } from './transport.js';
import { activeFold, ensureDuoModel, foldScale, naturalAngle, pendingScreen, shownScreen } from './fold.js';
import { onScreenOrientationChanged, overlayCanvas } from './inspect.js';

export let currentScreenBox = { width: 280, height: 606 };

/** A portrait screen box is this tall in CSS pixels (before zoom); a landscape one this wide less 66. */
export const SCREEN_BOX_HEIGHT = 606;

export let zoomFactor: number | 'fit' = 'fit';

export let showBezel = true;

/** Device and app orientations the in-simulator helper reported over the WebSocket (UIKit numbering). */
let reportedDevice: UIKitOrientation | null = null;

let reportedScreen: UIKitOrientation | null = null;

/** For a foldable, the screen the last report describes (the server reports the device held by its screen in use). */
let reportedFoldScreen: FoldScreen | null = null;

/** Where a rotate press is turning the device, shown at once and kept until the helper confirms it. */
let requestedDevice: { orientation: UIKitOrientation; until: number } | null = null;

/** The last orientation a press asked for, used without the helper when it agrees with the screen. */
let lastRequestedDevice: UIKitOrientation | null = null;

let lastTurn: 'left' | 'right' | null = null;

/** Clockwise degrees the drawn device is turned; it accumulates so each quarter turn animates the way it was pressed. */
export let deviceAngle = 0;

let deviceAngleFor: UIKitOrientation = 1;

/** The zoom scale applied to the device last (fit or fixed). */
export let currentScale = 1;

/** The orientation of the app on screen: from the helper, else the server's portrait/landscape. */
export function screenOrientation(): UIKitOrientation {
  if (reportedScreen) return reportedScreen;
  return snapshot?.activeDevice?.orientation === 'landscape' ? 3 : 1;
}

/** The orientation to draw the device in. */
function deviceOrientationNow(): UIKitOrientation {
  if (requestedDevice && performance.now() < requestedDevice.until) return requestedDevice.orientation;
  if (activeFold()) {
    // A foldable is held by the screen drawn, so it never turns while it folds: a report counts only when it
    // describes that screen; otherwise the inner screen turned a quarter, the cover upright.
    if (reportedDevice && reportedFoldScreen === shownScreen && !pendingScreen) return reportedDevice;
    return shownScreen === 'inner' ? 4 : 1;
  }
  if (reportedDevice) return reportedDevice;
  const screen = screenOrientation();
  if (lastRequestedDevice && isLandscape(lastRequestedDevice) === isLandscape(screen)) return lastRequestedDevice;
  return screen;
}

/** Turns the drawn device toward deviceOrientationNow(), the short way or the way the last press went. */
export function updateDeviceRotation() {
  const target = deviceOrientationNow();
  if (target === deviceAngleFor) return;
  let delta = (((clockwiseDegrees(target) - clockwiseDegrees(deviceAngleFor)) % 360) + 540) % 360 - 180;
  if (delta === -180 && lastTurn === 'right') delta = 180;
  deviceAngle += delta;
  deviceAngleFor = target;
  applyZoom();
}

export function rotateDevice(direction: 'left' | 'right') {
  const to = turnDevice(deviceOrientationNow(), direction);
  lastTurn = direction;
  lastRequestedDevice = to;
  requestedDevice = { orientation: to, until: performance.now() + 1500 };
  updateDeviceRotation();
  window.setTimeout(updateDeviceRotation, 1600);  // falls back to what the simulator reports
  void runControl('rotate', { to }).then((res) => {
    if (res) return;
    requestedDevice = null;
    lastRequestedDevice = null;
    updateDeviceRotation();
  });
}

/** Handles the helper's orientation report for the active simulator. */
export function applyOrientationReport(device: unknown, screen: unknown, fold: unknown) {
  const prevScreen = screenOrientation();
  reportedDevice = isUIKitOrientation(device) ? device : null;
  reportedScreen = isUIKitOrientation(screen) ? screen : null;
  reportedFoldScreen = fold === 'cover' || fold === 'inner' ? fold : null;
  if (requestedDevice && reportedDevice === requestedDevice.orientation) requestedDevice = null;
  if (screenOrientation() !== prevScreen) onScreenOrientationChanged();
  updateDeviceRotation();
}

// --- Device frames: each model's frame drawn from Xcode's device artwork (app_device_frame), with its screen's shape;
// the CSS frame stands in until it arrives, and when Xcode has no artwork for the model. ---
const deviceFrames = new Map<string, Promise<DeviceFrame | null>>();

export let deviceFrame: DeviceFrame | null = null;

/** A foldable's inner screen has its own frame artwork. */
export let innerFrame: DeviceFrame | null = null;

let deviceFrameUdid: string | null = null;

/** The frame around the screen box in CSS pixels, when a device frame is shown. */
let framePadding: { left: number; top: number; right: number; bottom: number } | null = null;

/** Frame artwork the server had none of (the helpers may not be ready yet, or the model has none): times asked, and when to ask again. */
const frameMisses = new Map<string, { count: number; retryAt: number }>();

function loadDeviceFrame(dev: DeviceInfo, screen: FoldScreen = 'cover') {
  const key = `${dev.deviceTypeIdentifier ?? dev.udid}|${screen}`;
  let pending = deviceFrames.get(key);
  if (!pending) {
    if (performance.now() < (frameMisses.get(key)?.retryAt ?? 0)) return;
    pending = app
      .callServerTool({ name: 'app_device_frame', arguments: { udid: dev.udid, screen } })
      .then((res: any) => (res?.structuredContent?.frame as DeviceFrame | null) ?? null)
      .catch(() => null);
    deviceFrames.set(key, pending);
  }
  if (screen === 'cover') deviceFrameUdid = dev.udid;
  void pending.then((frame) => {
    if (!frame) {
      // None yet: ask again later, less often each time (2 s, doubling up to a minute), instead of at once.
      deviceFrames.delete(key);
      const count = (frameMisses.get(key)?.count ?? 0) + 1;
      const wait = Math.min(60_000, 2000 * 2 ** (count - 1));
      frameMisses.set(key, { count, retryAt: performance.now() + wait });
      window.setTimeout(() => {
        if (snapshot?.activeUdid === dev.udid) updateScreenBoxSize();
      }, wait + 50);
      if (screen === 'cover' && deviceFrameUdid === dev.udid) deviceFrameUdid = null;
    } else {
      frameMisses.delete(key);
    }
    if (snapshot?.activeUdid !== dev.udid) return;
    const previous = screen === 'cover' ? deviceFrame : innerFrame;
    if (screen === 'cover') deviceFrame = frame;
    else innerFrame = frame;
    if (frame === previous) return;  // nothing new to lay out
    updateScreenBoxSize();
    applyZoom();
  });
}

export function layoutDeviceFrame() {
  const bezel = $('bezel');
  const box = $('screen-box');
  // A foldable's inner screen has its own artwork, drawn around its panel like the cover's.
  const frame = !showBezel || snapshot?.activeUdid !== deviceFrameUdid ? null : shownScreen === 'inner' ? innerFrame : deviceFrame;
  bezel.classList.toggle('chrome', Boolean(frame));
  if (!frame) {
    framePadding = null;
    bezel.style.padding = '';
    bezel.style.backgroundImage = '';
    box.style.maskImage = '';
    box.style.webkitMaskImage = '';
    ensureDuoModel();
    return;
  }
  const k = currentScreenBox.width / frame.screenWidth;  // CSS pixels per point; the box keeps the panel's portrait layout
  framePadding = {
    left: frame.screenX * k,
    top: frame.screenY * k,
    right: (frame.width - frame.screenX - frame.screenWidth) * k,
    bottom: (frame.height - frame.screenY - frame.screenHeight) * k,
  };
  bezel.style.padding = `${framePadding.top}px ${framePadding.right}px ${framePadding.bottom}px ${framePadding.left}px`;
  bezel.style.backgroundImage = `url("${frame.image}")`;
  const mask = frame.screenMask ? `url("${frame.screenMask}")` : '';
  box.style.maskImage = mask;
  box.style.webkitMaskImage = mask;
  ensureDuoModel();
}

export function updateScreenBoxSize() {
  const screenBox = $('screen-box');
  const snap = snapshot;
  const needsSetup = !snap || (!snap.demoMode && snap.env.state !== 'ready');
  $('bezel').classList.toggle('ipad', !needsSetup && snap?.activeDevice?.family === 'ipad');
  if (needsSetup) {
    screenBox.style.width = '';
    screenBox.style.height = '';
    currentScreenBox = { width: 280, height: 606 };
    return;
  }

  const activeUdid = snap.activeUdid;
  let refW = 393;
  let refH = 852;
  // A foldable switching screens: the screen to come, from its frame artwork, until its frames arrive.
  const coming = pendingScreen ? (pendingScreen.screen === 'inner' ? innerFrame : deviceFrame) : null;
  if (coming) {
    refW = coming.screenWidth;
    refH = coming.screenHeight;
  } else if (
    displayedFrameSize &&
    displayedFrameUdid === activeUdid &&
    displayedFrameSize.width > 0 &&
    displayedFrameSize.height > 0
  ) {
    refW = displayedFrameSize.width;
    refH = displayedFrameSize.height;
  } else if (snap.activeDevice) {
    refW = snap.activeDevice.screenPoints.width;  // the panel's portrait layout
    refH = snap.activeDevice.screenPoints.height;
  }

  let boxW: number;
  let boxH: number;
  const foldFrame = snap.activeDevice?.fold && innerFrame && deviceFrame ? (shownScreen === 'inner' ? innerFrame : deviceFrame) : null;
  if (foldFrame) {
    // A foldable's two screens belong to one device: both are drawn at one scale (see foldScale).
    boxW = foldFrame.screenWidth * foldScale();
    boxH = foldFrame.screenHeight * foldScale();
  } else if (refW > refH) {
    boxW = 540;
    boxH = Math.max(220, Math.min(420, Math.round(540 * (refH / refW))));
  } else {
    boxH = SCREEN_BOX_HEIGHT;
    boxW = Math.max(240, Math.min(460, Math.round(SCREEN_BOX_HEIGHT * (refW / refH))));
  }
  screenBox.style.width = `${boxW}px`;
  screenBox.style.height = `${boxH}px`;
  currentScreenBox = { width: boxW, height: boxH };
  if (snap.activeDevice && !snap.demoMode && deviceFrameUdid !== snap.activeDevice.udid) loadDeviceFrame(snap.activeDevice);
  if (snap.activeDevice?.fold && !snap.demoMode && !innerFrame) loadDeviceFrame(snap.activeDevice, 'inner');
  layoutDeviceFrame();
  layoutOverlay();
}

/**
 * The overlay (inspect boxes, annotations) is drawn in the app's upright coordinates, so it sits on the screen
 * turned the way the app is turned within the panel.
 */
export function layoutOverlay() {
  const screen = screenOrientation();
  const quarter = isLandscape(screen);
  overlayCanvas.style.width = `${quarter ? currentScreenBox.height : currentScreenBox.width}px`;
  overlayCanvas.style.height = `${quarter ? currentScreenBox.width : currentScreenBox.height}px`;
  overlayCanvas.style.transform = `translate(-50%, -50%) rotate(${-clockwiseDegrees(screen)}deg)`;
}

/** The device changed: the helper's and the pane's own orientation reports no longer apply. */
export function forgetOrientationReports() {
  reportedDevice = null;
  reportedScreen = null;
  reportedFoldScreen = null;
  requestedDevice = null;
  lastRequestedDevice = null;
}

export function setShowBezel(show: boolean) {
  showBezel = show;
}

export function setZoomFactor(next: number | 'fit') {
  zoomFactor = next;
}

export function forgetInnerFrame() {
  innerFrame = null;
}

export function setZoom(next: number | 'fit') {
  zoomFactor = next;
  applyZoom();
  void app.callServerTool({
    name: 'app_control',
    arguments: { action: 'save_prefs', payload: { zoom: zoomFactor } },
  });
}

export function applyZoom() {
  const bezel = $('bezel');
  const snap = snapshot;
  const showsDevice = Boolean(snap && (snap.demoMode || snap.env.state === 'ready'));
  const angle = showsDevice ? deviceAngle : 0;
  const sideways = Math.abs(Math.round(angle / 90)) % 2 === 1;
  if (zoomFactor === 'fit') {
    const stage = $('stage');
    const padX = framePadding ? framePadding.left + framePadding.right : showBezel ? 24 : 0;
    const padY = framePadding ? framePadding.top + framePadding.bottom : showBezel ? 24 : 0;
    let baseW = sideways ? currentScreenBox.height + padY : currentScreenBox.width + padX;
    let baseH = sideways ? currentScreenBox.width + padX : currentScreenBox.height + padY;
    let room = 1;
    if (activeFold() && innerFrame) {
      // A foldable fits as the open device whichever screen is in use, so it keeps its size as it folds and turns
      // over; half open, perspective draws its outer edges a little larger.
      const open = { width: innerFrame.height * foldScale(), height: innerFrame.width * foldScale() };
      const turned = Math.abs(Math.round((deviceAngle - naturalAngle()) / 90)) % 2 === 1;
      baseW = turned ? open.height : open.width;
      baseH = turned ? open.width : open.height;
      room = 0.96;
    }
    const availW = Math.max(200, stage.clientWidth - 32);
    const availH = Math.max(260, stage.clientHeight - 96);
    currentScale = Math.min(1.15, Math.max(0.45, room * Math.min(availW / baseW, availH / baseH)));
  } else {
    currentScale = zoomFactor;
  }
  bezelTransform = `scale(${currentScale.toFixed(3)}) rotate(${angle}deg)`;
  bezel.style.transform = `${screenSnapTranslate()}${bezelTransform}`;
  drawLastFrame();
  reportViewScale();
  scheduleScreenSnap();
}

/** The frame's transform as zoom and rotation set it, before the snap to whole pixels (see snapScreenToPixels). */
let bezelTransform = '';

/** How far the frame is moved, in CSS pixels, so the screen's canvas starts on a whole device pixel. */
let screenSnap = { x: 0, y: 0 };

let screenSnapTimer: number | null = null;

function screenSnapTranslate(): string {
  return screenSnap.x || screenSnap.y ? `translate(${screenSnap.x.toFixed(3)}px, ${screenSnap.y.toFixed(3)}px) ` : '';
}

/** Snaps once the frame's transform has settled (it animates for 0.4 s). */
function scheduleScreenSnap() {
  if (screenSnapTimer !== null) window.clearTimeout(screenSnapTimer);
  screenSnapTimer = window.setTimeout(snapScreenToPixels, 450);
}

/**
 * Moves the frame by under a device pixel so the screen's canvas starts on a whole device pixel. The canvas is drawn
 * at its on-screen size; at a fractional position the browser would resample it again, blending each pixel with its
 * neighbour (half a pixel off is the softest).
 */
function snapScreenToPixels() {
  screenSnapTimer = null;
  const rect = screenCanvas.getBoundingClientRect();
  if (!rect.width || !bezelTransform) return;
  const dpr = window.devicePixelRatio || 1;
  // Where the canvas would be without the current snap, and the smallest move that puts it on whole pixels.
  const left = (rect.left - screenSnap.x) * dpr;
  const top = (rect.top - screenSnap.y) * dpr;
  const next = { x: (Math.round(left) - left) / dpr, y: (Math.round(top) - top) / dpr };
  if (Math.abs(next.x - screenSnap.x) < 0.005 && Math.abs(next.y - screenSnap.y) < 0.005) return;
  screenSnap = next;
  const bezel = $('bezel');
  bezel.classList.add('instant');  // a move this small does not animate
  bezel.style.transform = `${screenSnapTranslate()}${bezelTransform}`;
  void bezel.offsetWidth;
  bezel.classList.remove('instant');
}

/**
 * How large the pane draws the screen, as a share of the screen's own pixels: a foldable's screens at the model's
 * scale, any other screen at its box's.
 */
function viewScale(): number | null {
  const dev = snapshot?.activeDevice;
  if (!dev || !(dev.screenPoints.scale > 0)) return null;
  const dpr = window.devicePixelRatio || 1;
  const pixelsPerPoint = activeFold()
    ? foldScale() * currentScale * dpr
    : (Math.max(currentScreenBox.width, currentScreenBox.height) / Math.max(dev.screenPoints.width, dev.screenPoints.height)) * currentScale * dpr;
  return pixelsPerPoint / dev.screenPoints.scale;
}

let sentViewScale: number | null = null;

/** A new connection has not heard how large the pane draws: tell it. */
export function reportViewScaleAfresh() {
  sentViewScale = null;
  reportViewScale();
}

let viewScaleTimer: number | null = null;

/** Tells the server how large the pane draws the screen (it encodes the video no larger), once the layout has settled. */
function reportViewScale() {
  if (viewScaleTimer !== null) return;
  viewScaleTimer = window.setTimeout(() => {
    viewScaleTimer = null;
    const scale = viewScale();
    if (scale === null || !serverSupportsViewScale || !ws || ws.readyState !== WebSocket.OPEN) return;
    const rounded = Math.round(scale * 100) / 100;
    if (rounded === sentViewScale) return;
    sentViewScale = rounded;
    ws.send(JSON.stringify({ type: 'view_scale', scale: rounded }));
  }, 200);
}

/** Refits the device to the pane when the pane is resized. The pane's entry calls this once at start. */
export function installLayout() {
  window.addEventListener('resize', () => {
    if (zoomFactor === 'fit') applyZoom();
  });
}
