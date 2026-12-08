// Touch on the screen: live gestures, two-finger gestures and the touch cursor.

import { clientToRotatedBoxPoint, classifyGesture } from './input-mapper.js';
import type { LogicalPoint } from './input-mapper.js';
import { isLandscape, clockwiseDegrees } from '../shared/orientation.js';
import { $ } from './dom.js';
import { snapshot } from './session.js';
import { displayedFrameUdid, screenCanvas } from './frames.js';
import { nextCmdSeq, sendManualInput, serverSupportsHinge, serverSupportsTouch, serverSupportsTwoFingers, ws } from './transport.js';
import { currentScale, currentScreenBox, deviceAngle, screenOrientation } from './layout.js';
import { duoHost, flatClientPoint } from './fold.js';
import { getOverlayDimensions, uiMode } from './inspect.js';

// --- Live Canvas Pointer Gestures (locked to pointerdown UDID; cancelled on device switch) ---
let activePointerId: number | null = null;

let pointerDownPt: LogicalPoint | null = null;

let pointerDownUdid: string | null = null;

let pointerDownTs = 0;

/**
 * A finger streamed live over the WebSocket: down now, the newest position each display frame, lift on release.
 * `pair` marks a two-finger gesture, and `second` is where its other finger is.
 */
let liveTouch: {
  udid: string;
  last: LogicalPoint;
  latest: LogicalPoint | null;
  framePending: boolean;
  pair: FingerPair | null;
  second: LogicalPoint | null;
} | null = null;

// --- Two fingers, as in Apple's Simulator app: Option-drag pinches with the second finger mirrored through the
// screen's center; Shift+Option-drag moves both fingers together, a fixed distance apart. ---
/** `offsetX/Y`: the second finger's distance from the pointer in page pixels, for a two-finger drag. */
type FingerPair = { parallel: boolean; offsetX: number; offsetY: number };

const fingerDots = [0, 1].map(() => {
  const dot = document.createElement('div');
  dot.className = 'finger-dot';
  document.body.appendChild(dot);
  return dot;
});

/** The second finger for the pointer at (x, y), in page pixels. A point reflection through the center is the same
 * whatever the device's zoom and rotation, so it needs no mapping. */
function secondFingerClient(x: number, y: number, pair: FingerPair | null): { x: number; y: number } {
  if (pair?.parallel) return { x: x + pair.offsetX, y: y + pair.offsetY };
  const box = $('screen-box').getBoundingClientRect();
  return { x: box.left + box.width - (x - box.left), y: box.top + box.height - (y - box.top) };
}

function clampToScreen(pt: LogicalPoint): LogicalPoint {
  const dims = getOverlayDimensions();
  return { x: Math.max(0, Math.min(dims.width, pt.x)), y: Math.max(0, Math.min(dims.height, pt.y)) };
}

function showFingerDots(at: { x: number; y: number } | null, pair: FingerPair | null = null) {
  const second = at ? secondFingerClient(at.x, at.y, pair) : null;
  [at, second].forEach((p, i) => {
    fingerDots[i].classList.toggle('visible', Boolean(p));
    if (p) {
      fingerDots[i].style.left = `${p.x}px`;
      fingerDots[i].style.top = `${p.y}px`;
    }
  });
}

// --- Touch cursor: a pointing hand over the screen; while pressing, tap arcs in front of the fingertip ---
const HAND_SVG =
  '<g transform="translate(3 7) scale(0.78)" stroke="#1f2937" stroke-width="1.7" stroke-linejoin="round" stroke-linecap="round">' +
  '<path fill="#ffffff" d="M11.5 2.5C10.1 2.5 9 3.6 9 5V15.5L7.6 14.2C6.6 13.3 5 13.4 4.2 14.4C3.4 15.4 3.5 16.8 4.4 17.7L9.6 23.4' +
  'C11.2 25.6 13.7 27 16.5 27H18.5C22.6 27 26 23.6 26 19.5V14.5C26 13.4 25.1 12.5 24 12.5C22.9 12.5 22 13.4 22 14.5V13.5' +
  'C22 12.4 21.1 11.5 20 11.5C18.9 11.5 18 12.4 18 13.5V12.5C18 11.4 17.1 10.5 16 10.5C14.9 10.5 14 11.4 14 12.5V5' +
  'C14 3.6 12.9 2.5 11.5 2.5Z"/><path fill="none" d="M14 12.5V16.5M18 13.5V17M22 14.5V17.5"/></g>';

const TAP_ARCS = 'M7.8 7.5A4.5 4.5 0 0 1 16.2 7.5M5.5 5.3A7.5 7.5 0 0 1 18.5 5.3';

const TAP_ARCS_SVG =
  `<g fill="none" stroke-linecap="round"><path stroke="#ffffff" stroke-width="3.4" d="${TAP_ARCS}"/>` +
  `<path stroke="#2563eb" stroke-width="1.7" d="${TAP_ARCS}"/></g>`;

/** The fingertip, in the cursor's 32 x 32 CSS pixels. */
const HAND_HOTSPOT = '12 9';

/** A quick click still shows the tap arcs this long. */
const MIN_PRESS_MS = 160;

function touchCursorValue(pressed: boolean, sharpOnHiDpi: boolean): string {
  const url = (size: number) => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 32 32">${HAND_SVG}${pressed ? TAP_ARCS_SVG : ''}</svg>`;
    return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
  };
  const image = sharpOnHiDpi ? `-webkit-image-set(${url(32)} 1x, ${url(64)} 2x)` : url(32);
  return `${image} ${HAND_HOTSPOT}, pointer`;
}

function installTouchCursors() {
  for (const [property, pressed] of [['--touch-cursor', false], ['--touch-cursor-pressed', true]] as const) {
    const sharp = touchCursorValue(pressed, true);
    document.documentElement.style.setProperty(property, CSS.supports('cursor', sharp) ? sharp : touchCursorValue(pressed, false));
  }
}

let pressShownUntil = 0;

let pressTimer: number | null = null;

function showPress(on: boolean) {
  if (pressTimer !== null) window.clearTimeout(pressTimer);
  pressTimer = null;
  if (on) {
    screenCanvas.classList.add('pressing');
    pressShownUntil = performance.now() + MIN_PRESS_MS;
    return;
  }
  const wait = pressShownUntil - performance.now();
  if (wait <= 0) {
    screenCanvas.classList.remove('pressing');
  } else {
    pressTimer = window.setTimeout(() => {
      pressTimer = null;
      screenCanvas.classList.remove('pressing');
    }, wait);
  }
}

export function sendHingeMove(degrees: number): boolean {
  const udid = snapshot?.activeUdid;
  if (!ws || ws.readyState !== WebSocket.OPEN || !serverSupportsHinge || !udid || displayedFrameUdid !== udid) return false;
  ws.send(JSON.stringify({ type: 'hinge', degrees, expectedUdid: udid, seq: nextCmdSeq() }));
  return true;
}

function sendTouch(phase: 'down' | 'move' | 'up', pt: LogicalPoint, udid: string, second?: LogicalPoint | null): boolean {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  const pair = second ? { x2: second.x, y2: second.y } : {};
  ws.send(JSON.stringify({ type: 'touch', phase, x: pt.x, y: pt.y, ...pair, expectedUdid: udid, seq: nextCmdSeq() }));
  return true;
}

/** Lift a live finger (release, cancel, blur, device switch) so the simulator never keeps a touch down. */
function endLiveTouch(pt?: LogicalPoint | null) {
  if (!liveTouch) return;
  const touch = liveTouch;
  liveTouch = null;
  sendTouch('up', pt ?? touch.latest ?? touch.last, touch.udid, touch.second);
  if (touch.pair) showFingerDots(null);
}

export function resetLivePointer() {
  endLiveTouch();
  showPress(false);
  if (activePointerId !== null) {
    try { screenCanvas.releasePointerCapture(activePointerId); } catch {}
    activePointerId = null;
  }
  pointerDownPt = null;
  pointerDownUdid = null;
}

function getLogicalPoint(e: PointerEvent): LogicalPoint | null {
  return snapshot?.activeDevice ? clientToScreenPoint(e.clientX, e.clientY) : null;
}

/**
 * Maps a pointer position to the app's upright coordinates (pt), undoing the zoom and the drawn rotation:
 * the device is turned by deviceAngle and the app within it by minus its own clockwise angle.
 */
export function clientToScreenPoint(clientX: number, clientY: number): LogicalPoint {
  ({ x: clientX, y: clientY } = flatClientPoint(clientX, clientY));
  const bounds = $('screen-box').getBoundingClientRect();  // its center is the rotation center
  const screen = screenOrientation();
  const quarter = isLandscape(screen);
  const size = {
    width: (quarter ? currentScreenBox.height : currentScreenBox.width) * currentScale,
    height: (quarter ? currentScreenBox.width : currentScreenBox.height) * currentScale,
  };
  const center = { x: bounds.left + bounds.width / 2, y: bounds.top + bounds.height / 2 };
  const n = clientToRotatedBoxPoint(clientX, clientY, center, size, deviceAngle - clockwiseDegrees(screen));
  const dims = getOverlayDimensions();
  return { x: Math.round(n.x * dims.width), y: Math.round(n.y * dims.height) };
}

/**
 * A press on the screen, or on the bezel around it: there it starts at the nearest point of the screen's edge,
 * like a finger sliding in from the frame, which is how the system edge gestures (home, app switcher,
 * Notification Center, Control Center) begin.
 */
function beginPointer(e: PointerEvent) {
  if (uiMode !== 'live' || e.button !== 0) return;
  const activeUdid = snapshot?.activeUdid ?? null;
  if (!activeUdid || !displayedFrameUdid || displayedFrameUdid !== activeUdid) return;
  const pt = getLogicalPoint(e);
  if (!pt) return;
  // Two fingers need the live connection (they cannot be replayed on release) and start on the screen itself.
  const wantsPair = e.altKey && e.target === screenCanvas;
  if (wantsPair && !(serverSupportsTwoFingers && ws?.readyState === WebSocket.OPEN)) return;
  let pair: FingerPair | null = null;
  let second: LogicalPoint | null = null;
  if (wantsPair) {
    const mirrored = secondFingerClient(e.clientX, e.clientY, null);
    pair = { parallel: e.shiftKey, offsetX: mirrored.x - e.clientX, offsetY: mirrored.y - e.clientY };
    second = clampToScreen(clientToScreenPoint(mirrored.x, mirrored.y));
    showFingerDots({ x: e.clientX, y: e.clientY }, pair);
  }
  activePointerId = e.pointerId;
  pointerDownPt = pt;
  pointerDownUdid = displayedFrameUdid;
  pointerDownTs = performance.now();
  showPress(true);
  try { screenCanvas.setPointerCapture(e.pointerId); } catch {}
  // With the WebSocket open the finger goes down on the simulator right away; otherwise the gesture is
  // replayed as a tap or swipe on release through MCP.
  if (serverSupportsTouch && sendTouch('down', pt, displayedFrameUdid, second)) {
    liveTouch = { udid: displayedFrameUdid, last: pt, latest: null, framePending: false, pair, second };
  }
}

/** Wires pointer and keyboard input on the screen and the device frame. The pane's entry calls this once at start. */
export function installTouchInput() {
  installTouchCursors();

  screenCanvas.addEventListener('pointerdown', beginPointer);

  $('bezel').addEventListener('pointerdown', (e) => {
    if (e.target === $('bezel')) beginPointer(e);  // the frame itself, not the screen or the setup page
  });

  duoHost.addEventListener('pointerdown', beginPointer);  // the drawn model stands in for the flat screen and frame

  screenCanvas.addEventListener('pointermove', (e) => {
    const touch = liveTouch;
    if (touch?.pair) showFingerDots({ x: e.clientX, y: e.clientY }, touch.pair);
    else if (!touch) showFingerDots(e.altKey && uiMode === 'live' ? { x: e.clientX, y: e.clientY } : null);
    if (!touch || activePointerId !== e.pointerId) return;
    const pt = getLogicalPoint(e);
    if (!pt) return;
    touch.latest = pt;
    if (touch.pair) {
      const second = secondFingerClient(e.clientX, e.clientY, touch.pair);
      touch.second = clampToScreen(clientToScreenPoint(second.x, second.y));
    }
    if (touch.framePending) return;
    touch.framePending = true;
    requestAnimationFrame(() => {
      touch.framePending = false;
      if (liveTouch !== touch || !touch.latest) return;
      sendTouch('move', touch.latest, touch.udid, touch.second);
      touch.last = touch.latest;
      touch.latest = null;
    });
  });

  screenCanvas.addEventListener('pointerup', (e) => {
    if (uiMode !== 'live' || activePointerId !== e.pointerId || !pointerDownPt || !pointerDownUdid) return;
    if (liveTouch) {
      endLiveTouch(getLogicalPoint(e));
      resetLivePointer();
      return;
    }
    const startUdid = pointerDownUdid;
    const endPt = getLogicalPoint(e) ?? pointerDownPt;
    const elapsed = performance.now() - pointerDownTs;
    const gesture = classifyGesture(pointerDownPt, endPt, elapsed);
    resetLivePointer();

    if (startUdid !== displayedFrameUdid || startUdid !== snapshot?.activeUdid) {
      return; // Device changed mid-gesture -> discard safely
    }

    if (gesture.kind === 'tap') {
      void sendManualInput({ type: 'tap', x: gesture.pt.x, y: gesture.pt.y }, startUdid);
    } else {
      void sendManualInput(
        {
          type: 'swipe',
          fromX: gesture.from.x,
          fromY: gesture.from.y,
          toX: gesture.to.x,
          toY: gesture.to.y,
          durationMs: gesture.durationMs,
        },
        startUdid,
      );
    }
  });

  screenCanvas.addEventListener('pointercancel', resetLivePointer);

  screenCanvas.addEventListener('pointerleave', () => {
    if (!liveTouch?.pair) showFingerDots(null);
  });

  window.addEventListener('keyup', (e) => {
    if (e.key === 'Alt' && !liveTouch?.pair) showFingerDots(null);
  });

  screenCanvas.addEventListener('lostpointercapture', () => {
    endLiveTouch();
    showPress(false);
    activePointerId = null;
    pointerDownPt = null;
    pointerDownUdid = null;
  });

  window.addEventListener('blur', resetLivePointer);

  window.addEventListener('keydown', (e) => {
    if (uiMode !== 'live' || !snapshot?.activeDevice) return;
    if (document.activeElement && ['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement.tagName)) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key.length === 1) {
      void sendManualInput({ type: 'type', text: e.key });
    } else if (['Backspace', 'Enter', 'Tab', 'Escape'].includes(e.key)) {
      void sendManualInput({ type: 'key', key: e.key });
    }
  });
}
