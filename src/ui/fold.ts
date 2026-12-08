// Foldables: the hinge, which screen is shown, the solid model while folding, and the fold controls.

import { DuoModel, rightTurnFor } from './duo-model.js';
import { foldPositionAt } from '../shared/types.js';
import type { FoldScreen, FoldState, FoldPosition } from '../shared/types.js';
import { clockwiseDegrees } from '../shared/orientation.js';
import { $ } from './dom.js';
import { refreshState, runControl, snapshot } from './session.js';
import { displayedFrameUdid, drawLastFrame, notePaintedFrame, screenCanvas, screenCtx, screenFrames, setDisplayedFrameSize } from './frames.js';
import { SCREEN_BOX_HEIGHT, applyZoom, currentScale, deviceAngle, deviceFrame, innerFrame, updateDeviceRotation, updateScreenBoxSize } from './layout.js';
import { sendHingeMove } from './touch.js';
import { uiMode } from './inspect.js';

// --- Foldables: a hinge with a cover screen outside and an inner screen across both halves. The pane draws the
// screen the server reports in use; while its own fold request is under way it shows the screen to expect at once.
// While it folds, half open, or turns from one screen to the other, the device is drawn as a solid model (see
// duo-model.ts): the half with the screen in use faces the viewer, and a change of screen turns the device over like
// a book. Fully open or closed it is the flat frame, at the same scale. ---
export const duoHost = document.createElement('div');

duoHost.className = 'duo-host';

$('bezel').appendChild(duoHost);

const duoModel = new DuoModel(duoHost);

/** The device type the model is built for, and whether its artwork is in. */
let duoModelKey: string | null = null;

let duoModelReady = false;

export let shownScreen: FoldScreen = 'cover';

/** The screen the pane switched to ahead of the server, until the server reports it (or gives up on it). */
export let pendingScreen: { screen: FoldScreen; until: number } | null = null;

/** The hinge angle drawn now, moving toward the one reported or asked for. */
let shownHinge = 180;

/** Which side faces the viewer as drawn now: 0 the inner screen, 1 the cover (see DuoPose). */
let shownFacing = 0;

let hingeAnimation: { from: number; to: number; start: number; ms: number; then?: () => void } | null = null;

/** A turn over: the facing (see DuoPose.cover) and the right half's turn, from where they were to where they end up. */
let facingAnimation: { from: number; to: number; rightFrom: number; start: number; ms: number } | null = null;

/** The right half's turn while the device turns over (see DuoPose.right); null otherwise. */
let shownRight: number | null = null;

/**
 * How much the view follows the opening with the cover facing (see DuoPose.follow): it eases to 1 while the slider is
 * dragged, and back to 0 once the fold has ended, so the cover in use faces the viewer at rest.
 */
let shownFollow = 0;

let followAnimation: { from: number; to: number; start: number; ms: number } | null = null;

let hingeFrame: number | null = null;

let hingeDragging = false;

/** The screen just switched to shows no picture yet; its first one fades in (see drawLastFrame). */
let screenFading = false;

/** The foldable whose state the pane drew last: a new one is drawn as it is, without folding into place. */
let foldSyncedUdid: string | null = null;

/** The pane's own fold request, and until when it stands over the hinge angles the server reports (which may predate it). */
let ownFoldDegrees = 180;

let ownFoldUntil = 0;

/** The pane is folding the device itself: dragging the slider, switching screens, or waiting for its request. */
export function paneFolding(): boolean {
  return hingeDragging || Boolean(pendingScreen) || performance.now() < ownFoldUntil;
}

/** The hinge angle to draw toward: the slider while it is dragged, the pane's own request while it stands, else the server's. */
function targetHinge(): number {
  if (hingeDragging) return Number($<HTMLInputElement>('hinge-range').value);
  if (performance.now() < ownFoldUntil) return ownFoldDegrees;
  return activeFold()?.hinge ?? 180;
}

let lastHingeSent = 0;

/**
 * How long the pane draws a fold of `degrees`: about two thirds of a second all the way, less for less, so the hinge
 * moves at a steady pace whichever position it goes to.
 */
function foldDrawMs(degrees: number): number {
  return Math.round(260 + 420 * Math.min(1, Math.abs(degrees) / 180));
}

/** A turn to the other screen takes at least this long, however little the hinge moves. */
const TURN_MS = 400;

/** A screen the pane switched to ahead of the server stands this long at most (a fold SpringBoard does not follow at once takes a few seconds). */
const PENDING_SCREEN_MS = 9000;

const HALF_OPEN_DEGREES = 130;

export const FOLD_BUTTONS = [
  ['pill-fold-closed', 'closed'],
  ['pill-fold-half', 'half_open'],
  ['pill-fold-open', 'open'],
] as const;

export function activeFold(): FoldState | undefined {
  return snapshot?.activeDevice?.state === 'Booted' ? snapshot.activeDevice.fold : undefined;
}

function facingFor(screen: FoldScreen): number {
  return screen === 'cover' ? 1 : 0;
}

/**
 * The model stands in for the flat frame: the pane shows a foldable's live screen, and it is not lying fully open
 * with the inner screen in use, or fully closed with the cover.
 */
function modelShown(): boolean {
  if (!activeFold() || !duoModelReady || uiMode !== 'live') return false;
  const restingOpen = shownScreen === 'inner' && shownFacing <= 0.001 && shownHinge >= 179.5;
  const restingClosed = shownScreen === 'cover' && shownFacing >= 0.999 && shownHinge <= 0.5;
  return !(restingOpen || restingClosed);
}

/** CSS pixels per point for a foldable: one scale for both screens, the inner panel's height filling the screen box's. */
export function foldScale(): number {
  return innerFrame ? SCREEN_BOX_HEIGHT / innerFrame.screenHeight : 1;
}

/** How the frame is turned for the screen drawn: the inner screen's panel a quarter clockwise, the cover not. */
export function naturalAngle(): number {
  return shownScreen === 'inner' ? clockwiseDegrees(4) : 0;
}

/** Builds the model once both screens' artwork is in (each foldable model has its own). */
export function ensureDuoModel() {
  const dev = snapshot?.activeDevice;
  if (!dev?.fold || !innerFrame || !deviceFrame || snapshot?.demoMode) return;
  const key = dev.deviceTypeIdentifier ?? dev.udid;
  if (key === duoModelKey) {
    layoutModel();
    return;
  }
  duoModelKey = key;
  duoModelReady = false;
  void duoModel.setArtwork(innerFrame, deviceFrame).then(
    () => {
      if (duoModelKey !== key) return;
      duoModelReady = true;
      layoutModel();
      updateModel();
    },
    () => {
      if (duoModelKey === key) duoModelKey = null;  // try again with the next state update
    },
  );
}

/** Places the model in the frame: at its middle, at the foldable's scale, turned back to the device's own landscape. */
function layoutModel() {
  if (!duoModelReady) return;
  duoModel.root.style.transform = `rotate(${-naturalAngle()}deg) scale(${foldScale()}) translate(-50%, -50%)`;
  paintedFaces.clear();  // the model may be new, or drawn at another size
  paintModelScreen();
}

/** The picture each face of the model shows, so that a step of an animation does not redraw an unchanged one. */
export const paintedFaces = new Map<FoldScreen, { source: CanvasImageSource; pixels: number }>();

/** Draws each screen's newest picture onto its face of the model (see paintModelFace). */
export function paintModelScreen() {
  paintModelFace('inner');
  paintModelFace('cover');
}

/**
 * Draws a screen's newest picture onto its face of the model: its own video frame, in the panel's layout already, so
 * the picture is scaled once; for the screen drawn now without one, the screen canvas (image frames, or blank while
 * it waits for its first picture). Any other screen is dark. A dark screen's video is black, so each face shows what
 * its screen shows, both of them while a fold lights both.
 */
export function paintModelFace(screen: FoldScreen) {
  if (!modelShown()) return;
  const pixels = foldScale() * currentScale * (window.devicePixelRatio || 1);
  const own = screenFrames.get(screen);
  const frame = own && own.turn === 0 ? own : null;
  if (!frame && screen !== shownScreen) {
    if (paintedFaces.has(screen)) duoModel.clearScreen(screen);
    paintedFaces.delete(screen);
    return;
  }
  const source = frame ? frame.source : screenCanvas;
  const painted = paintedFaces.get(screen);
  if (frame && painted?.source === source && painted.pixels === pixels) return;
  const width = frame ? frame.sourceWidth : screenCanvas.width;
  const height = frame ? frame.sourceHeight : screenCanvas.height;
  if (screen === 'inner') duoModel.drawInner(source, width, height, pixels);
  else duoModel.drawCover(source, width, height, pixels);
  paintedFaces.set(screen, { source, pixels });
}

/** Follows the server's report: the screen in use and the hinge angle. */
export function syncFold() {
  const fold = activeFold();
  if (!fold) {
    pendingScreen = null;
    hingeAnimation = null;
    facingAnimation = null;
    followAnimation = null;
    shownRight = null;
    shownFollow = 0;
    foldSyncedUdid = null;
    setShownScreen('cover');
    shownHinge = 180;
    shownFacing = 0;
    updateModel();
    updateFoldControls();
    return;
  }
  if (foldSyncedUdid !== snapshot?.activeUdid) {
    // A foldable shown for the first time is drawn as it is.
    foldSyncedUdid = snapshot?.activeUdid ?? null;
    pendingScreen = null;
    setShownScreen(fold.screen);
    hingeAnimation = null;
    facingAnimation = null;
    followAnimation = null;
    shownRight = null;
    shownFollow = 0;
    shownHinge = fold.hinge;
    shownFacing = facingFor(fold.screen);
    updateModel();
    updateFoldControls();
    return;
  }
  if (pendingScreen && (fold.screen === pendingScreen.screen || performance.now() > pendingScreen.until)) endPendingScreen();
  if (!pendingScreen) setShownScreen(fold.screen);
  if (!paneFolding() && !hingeAnimation) followHinge(fold.hinge);
  updateFoldControls();
}

/**
 * Draws the hinge at `degrees` reported by the server (a fold by the agent or another tool): past 80 or 100 degrees the
 * device turns to the screen to expect at once, as for the pane's own folds, and the server's report confirms it.
 */
export function followHinge(degrees: number) {
  const heading = screenForHinge(degrees);
  if (heading && heading !== shownScreen && !pendingScreen) {
    pendingScreen = { screen: heading, until: performance.now() + PENDING_SCREEN_MS };
    setShownScreen(heading);
  }
  animateHinge(degrees);
}

/**
 * Draws the device with `screen`. A change of screen turns the device over (see DuoPose) while the hinge moves. Each
 * face keeps showing its own screen (see paintModelFace): the new screen's picture shows at once when it lit up
 * during the fold, else it is dark until its first picture, which fades in.
 */
function setShownScreen(screen: FoldScreen) {
  if (screen === shownScreen) return;
  const previous = shownScreen;
  shownScreen = screen;
  const bezel = $('bezel');
  bezel.classList.add('instant');
  window.setTimeout(() => bezel.classList.remove('instant'), 80);
  // An image frame (which does not name its screen) was the screen left's.
  const image = screenFrames.get('main');
  if (image) image.source.close();
  screenFrames.delete('main');
  // The box takes the new screen's size; its own video frame may have arrived already (see paintVideoFrame).
  const waiting = screenFrames.get(screen) ?? null;
  screenCtx.clearRect(0, 0, screenCanvas.width, screenCanvas.height);
  screenCanvas.style.transition = 'none';
  screenCanvas.style.opacity = waiting ? '1' : '0';
  screenFading = !waiting;
  duoModel.showScreen(previous, true);
  if (waiting) {
    duoModel.showScreen(screen, true);
  } else {
    duoModel.clearScreen(screen);
    duoModel.showScreen(screen, false);
    paintedFaces.delete(screen);
  }
  setDisplayedFrameSize(null);
  updateScreenBoxSize();
  updateDeviceRotation();
  applyZoom();
  layoutModel();
  const udid = displayedFrameUdid ?? snapshot?.activeUdid;
  if (waiting && udid) {
    notePaintedFrame(udid, waiting.sourceWidth, waiting.sourceHeight);
    drawLastFrame();
  }
  if (activeFold() && foldSyncedUdid === snapshot?.activeUdid) {
    // The device turns over while the hinge moves, both over the same time.
    const ms = Math.max(TURN_MS, foldDrawMs(targetHinge() - shownHinge));
    animateFacing(facingFor(screen), ms);
    animateHinge(targetHinge(), undefined, ms);
  }
  updateModel();
}

/** The first picture of a foldable's screen just switched to fades in (see setShownScreen). */
export function fadeInNewScreen() {
  if (!screenFading) return;
  screenFading = false;
  screenCanvas.style.transition = 'opacity 0.22s ease-out';
  screenCanvas.style.opacity = '1';
  duoModel.showScreen(shownScreen, true);
}

/** The device changed: no screen switch is pending any more. */
export function forgetPendingScreen() {
  pendingScreen = null;
}

/** The server has confirmed the screen the pane switched to (or it gave up on it): image frames draw again. */
function endPendingScreen() {
  pendingScreen = null;
  drawLastFrame();
}

/** Moves the drawn hinge to `to` degrees (easing out), then runs `then`. */
function animateHinge(to: number, then?: () => void, ms = foldDrawMs(to - shownHinge)) {
  if (Math.abs(to - shownHinge) < 0.5 && !then) {
    if (!hingeAnimation) {
      shownHinge = to;
      updateModel();
    }
    return;
  }
  hingeAnimation = { from: shownHinge, to, start: performance.now(), ms, then };
  if (hingeFrame === null) scheduleHingeStep();
}

/** Turns the drawn device toward `to` (0 the inner screen facing the viewer, 1 the cover). */
function animateFacing(to: number, ms = TURN_MS) {
  if (Math.abs(to - shownFacing) < 0.001) {
    facingAnimation = null;
    shownFacing = to;
    shownRight = null;
    return;
  }
  const rightFrom = shownRight ?? rightTurnFor(shownHinge, shownFacing, shownFollow);
  facingAnimation = { from: shownFacing, to, rightFrom, start: performance.now(), ms };
  if (hingeFrame === null) scheduleHingeStep();
}

/** Eases how much the view follows the opening (see shownFollow) toward `to`. */
function animateFollow(to: number, ms = TURN_MS) {
  if (Math.abs(to - (followAnimation?.to ?? shownFollow)) < 0.001) return;
  followAnimation = { from: shownFollow, to, start: performance.now(), ms };
  if (hingeFrame === null) scheduleHingeStep();
}

/** The next animation frame, or a timer where the browser holds frames back (a pane in the background). */
function scheduleHingeStep() {
  let done = false;
  const run = () => {
    if (done) return;
    done = true;
    stepHinge(performance.now());
  };
  hingeFrame = window.requestAnimationFrame(run);
  window.setTimeout(run, 50);
}

function stepHinge(now: number) {
  hingeFrame = null;
  const ease = (t: number) => 1 - Math.pow(1 - t, 3);
  const hinge = hingeAnimation;
  const facing = facingAnimation;
  const follow = followAnimation;
  if (!hinge && !facing && !follow) return;
  if (follow) {
    const t = Math.min(1, (now - follow.start) / follow.ms);
    shownFollow = follow.from + (follow.to - follow.from) * ((1 - Math.cos(Math.PI * t)) / 2);
    if (t >= 1) followAnimation = null;
  }
  let hingeDone = false;
  if (hinge) {
    // A fold eases in and out like a hinge moved by hand; the short steps of a dragged slider only ease out.
    const t = Math.min(1, (now - hinge.start) / hinge.ms);
    const e = hinge.ms > 150 ? (1 - Math.cos(Math.PI * t)) / 2 : ease(t);
    shownHinge = hinge.from + (hinge.to - hinge.from) * e;
    hingeDone = t >= 1;
  }
  if (facing) {
    // Eased both ways, so the turn over starts and ends gently.
    const t = Math.min(1, (now - facing.start) / facing.ms);
    const e = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
    shownFacing = facing.from + (facing.to - facing.from) * e;
    // The right half moves straight from where it was to where it ends up, for the angle the hinge is heading to; the
    // left half swings about it.
    const heading = hingeAnimation?.to ?? shownHinge;
    shownRight = facing.rightFrom + (rightTurnFor(heading, facing.to, shownFollow) - facing.rightFrom) * e;
    if (t >= 1) {
      facingAnimation = null;
      shownRight = null;
    }
  }
  updateModel();
  if (hingeDone && hingeAnimation === hinge) {
    hingeAnimation = null;
    hinge?.then?.();
    const fold = activeFold();
    if (fold && !paneFolding() && Math.abs(fold.hinge - shownHinge) >= 0.5) animateHinge(fold.hinge);
  }
  if (hingeAnimation || facingAnimation || followAnimation) scheduleHingeStep();
}

/** Shows the model or the flat frame, poses the model as drawn now, and moves the fold controls with it. */
export function updateModel() {
  updateFoldControls();
  const shown = modelShown();
  $('bezel').classList.toggle('folded', shown);
  duoHost.classList.toggle('visible', shown);
  if (!shown) return;
  duoModel.setPose({ hinge: shownHinge, cover: shownFacing, follow: shownFollow, ...(shownRight === null ? {} : { right: shownRight }) });
  paintModelScreen();
}

/**
 * The position buttons and the hinge slider, one control (shown once the server has read the foldable): the slider
 * follows the hinge as drawn, moving with every fold, and the button lit is the position being folded to (the slider
 * while it is dragged, the pane's own request while it stands, else the server's report).
 */
function updateFoldControls() {
  const fold = activeFold();
  const target = fold ? foldPositionAt(targetHinge()) : null;
  for (const [id, position] of FOLD_BUTTONS) {
    $(id).style.display = fold ? 'inline-flex' : 'none';
    $(id).classList.toggle('active', target === position);
  }
  $('hinge-slider').classList.toggle('visible', Boolean(fold));
  if (fold && !hingeDragging) setSliderValue(shownHinge);
}

function setSliderValue(degrees: number) {
  const range = $<HTMLInputElement>('hinge-range');
  range.value = String(Math.round(degrees));
  $('hinge-value').textContent = `${Math.round(degrees)}°`;
}

/**
 * The screen a hinge angle calls for: the server sees to it that the inner screen is in use from 100 degrees and the
 * cover up to 80 (see fold() in ws-hub.ts); between them, either.
 */
function screenForHinge(degrees: number): FoldScreen | null {
  return degrees >= 100 ? 'inner' : degrees <= 80 ? 'cover' : null;
}

/** Folds to `degrees`, drawing the fold and the change of screen right away; the server's report then confirms or corrects it. */
async function foldTo(degrees: number) {
  const fold = activeFold();
  if (!fold) return;
  // From here until the server has answered (and a moment after), this request is what the pane draws toward.
  ownFoldDegrees = degrees;
  ownFoldUntil = Infinity;
  const expected = screenForHinge(degrees) ?? shownScreen;
  if (expected !== shownScreen) {
    pendingScreen = { screen: expected, until: performance.now() + PENDING_SCREEN_MS };
    setShownScreen(expected);  // turns the device over as the hinge moves to `degrees`
  } else {
    animateHinge(degrees);
  }
  lastHingeSent = performance.now();
  await runControl('fold', { angle: degrees });
  ownFoldUntil = performance.now() + 1500;  // reports already on their way may still carry the old angle
  // The server has waited for SpringBoard to move to the screen: what it reports now stands, and the screen in use
  // turns to face the viewer (a cover SpringBoard kept at a wide angle included).
  if (pendingScreen && !hingeAnimation) endPendingScreen();
  if (!hingeDragging) animateFollow(0);
  void refreshState(false).catch(() => {});
}

/** The position buttons are the slider's presets: closed at 0 degrees, half open at 130 (the inner screen in use), open at 180. */
export function foldDevice(position: FoldPosition) {
  if (!activeFold()) return;
  const degrees = position === 'closed' ? 0 : position === 'open' ? 180 : HALF_OPEN_DEGREES;
  if (Math.abs(targetHinge() - degrees) < 1) return;  // there already, or on the way
  void foldTo(degrees);
}

/**
 * Where a pointer on the model lands on the flat frame's screen, in client pixels: undo the bezel's zoom and turn and
 * the model's own turn, find the point on the screen in use (see DuoModel.screenPointAt), and place it on the flat
 * screen box as the flat frame draws it. A point off the screen goes to its nearest edge, like a press on the frame.
 */
export function flatClientPoint(clientX: number, clientY: number): { x: number; y: number } {
  if (!modelShown()) return { x: clientX, y: clientY };
  const bounds = $('bezel').getBoundingClientRect();  // the bezel turns and zooms about its center
  const cx = bounds.left + bounds.width / 2;
  const cy = bounds.top + bounds.height / 2;
  const k = foldScale();
  const back = ((naturalAngle() - deviceAngle) * Math.PI) / 180;
  const dx = (clientX - cx) / (currentScale * k);
  const dy = (clientY - cy) / (currentScale * k);
  const qx = dx * Math.cos(back) - dy * Math.sin(back);
  const qy = dx * Math.sin(back) + dy * Math.cos(back);
  const p = duoModel.screenPointAt(qx, qy, shownScreen, true);
  const frame = shownScreen === 'inner' ? innerFrame : deviceFrame;
  if (!p || !frame) return { x: clientX, y: clientY };
  // On the panel's portrait layout: the inner screen's landscape is that panel turned a quarter clockwise.
  const panel = shownScreen === 'inner' ? { x: p.y, y: frame.screenHeight - p.x } : p;
  const box = $('screen-box').getBoundingClientRect();
  const bx = box.left + box.width / 2;
  const by = box.top + box.height / 2;
  const px = (panel.x - frame.screenWidth / 2) * k * currentScale;
  const py = (panel.y - frame.screenHeight / 2) * k * currentScale;
  const a = (deviceAngle * Math.PI) / 180;
  return { x: bx + px * Math.cos(a) - py * Math.sin(a), y: by + px * Math.sin(a) + py * Math.cos(a) };
}

/** Wires the hinge slider. The pane's entry calls this once at start. */
export function installFoldSlider() {
  $('hinge-range').addEventListener('input', () => {
    const degrees = Number($<HTMLInputElement>('hinge-range').value);
    hingeDragging = true;
    animateFollow(1);  // a device opened by hand is seen opening
    $('hinge-value').textContent = `${degrees}°`;
    // The screen the angle calls for shows at once; SpringBoard moves there once the slider stops (the server's video
    // is already on it).
    const heading = screenForHinge(degrees);
    if (heading && heading !== shownScreen) {
      pendingScreen = { screen: heading, until: Infinity };
      setShownScreen(heading);
    }
    if (pendingScreen) pendingScreen.until = Infinity;  // stands while the slider is held
    animateHinge(degrees, undefined, 80);
    // While dragging, move the hinge as the slider goes, at most every 120 ms: over the live connection, which keeps
    // the moves in order and on time, else as quick tool calls.
    if (performance.now() - lastHingeSent > 120) {
      lastHingeSent = performance.now();
      if (!sendHingeMove(degrees)) void runControl('fold', { angle: degrees, quick: true });
    }
  });

  $('hinge-range').addEventListener('change', () => {
    hingeDragging = false;
    if (pendingScreen) pendingScreen.until = performance.now() + PENDING_SCREEN_MS;
    void foldTo(Number($<HTMLInputElement>('hinge-range').value));
  });
}
