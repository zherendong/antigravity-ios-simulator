// Inspect and Annotate: the element overlay, annotations, and screenshots attached to the chat.

import type { AxNode } from '../shared/types.js';
import { getEffectiveScreenDimensions } from './input-mapper.js';
import type { LogicalPoint } from './input-mapper.js';
import { isLandscape, clockwiseDegrees } from '../shared/orientation.js';
import { hitTestAxNode, formatAxTree, formatAxNodeLine } from '../shared/ax-format.js';
import { $, showToast } from './dom.js';
import { app } from './host.js';
import { refreshState, snapshot } from './session.js';
import { displayedFrameSize, displayedFrameUdid, drawTurned, screenCanvas, shownFrame, shownFramePanelSize } from './frames.js';
import { requestKeyframe } from './video.js';
import { currentScale, currentScreenBox, layoutOverlay, screenOrientation, showBezel } from './layout.js';
import { updateModel } from './fold.js';
import { clientToScreenPoint } from './touch.js';

export const overlayCanvas = $<HTMLCanvasElement>('overlay');

const overlayCtx = overlayCanvas.getContext('2d')!;

export let uiMode: 'live' | 'inspect' | 'annotate' = 'live';

let inspectedTree: AxNode | null = null;

let inspectedTreeUdid: string | null = null;

let hoveredAxNode: AxNode | null = null;

let selectedAxNode: AxNode | null = null;

let selectedAxCompact: string | null = null;

let inspectRequestSeq = 0;

let lastRemeasureKey: string | null = null;

const INSPECT_IDLE_LABEL = 'Inspect (paused) — hover & click';

/** Inspect boxes and annotations belong to one screen layout; start over when the app turns. */
export function onScreenOrientationChanged() {
  if (uiMode === 'inspect') {
    resetInspectState();
    void loadInspectTree();
  } else if (uiMode === 'annotate') {
    annotateStrokes = [];
    clearOverlay();
  }
  layoutOverlay();
}

// --- Inspect Mode & Annotate Mode ---
let annotateDrawing = false;

let annotateStrokes: Array<Array<{ x: number; y: number }>> = [];

function resetInspectState() {
  inspectRequestSeq++;
  inspectedTree = null;
  inspectedTreeUdid = null;
  hoveredAxNode = null;
  selectedAxNode = null;
  selectedAxCompact = null;
}

/**
 * Annotate always draws on a frozen frame. Inspect freezes once its UI tree has loaded, so the
 * cached tree and the picture on screen describe the same moment; Refresh unfreezes and reloads.
 */
export function isScreenFrozen(): boolean {
  return uiMode === 'annotate' || (uiMode === 'inspect' && inspectedTree !== null);
}

/**
 * The one logical screen size used for live taps, the inspect overlay and annotations. The server
 * fills `screenPoints` from the element tree's root when it can read the tree, so it matches tap space.
 */
export function getOverlayDimensions(): { width: number; height: number } {
  const dev = snapshot?.activeDevice;
  return dev
    ? getEffectiveScreenDimensions(dev.screenPoints, isLandscape(screenOrientation()) ? 'landscape' : 'portrait')
    : { width: 393, height: 852 };
}

/**
 * Foldables (and models missing from the server's fallback table) can show a frame whose aspect
 * ratio disagrees with `screenPoints`; ask the server to re-measure once per device and frame size.
 */
export function checkScreenGeometry() {
  const dev = snapshot?.activeDevice;
  if (!dev || !displayedFrameSize || displayedFrameUdid !== dev.udid || !snapshot?.capabilities.accessibilityTree) return;
  const portraitRatio = (w: number, h: number) => Math.min(w, h) / Math.max(w, h);
  const frameRatio = portraitRatio(displayedFrameSize.width, displayedFrameSize.height);
  const pointsRatio = portraitRatio(dev.screenPoints.width, dev.screenPoints.height);
  if (Math.abs(frameRatio - pointsRatio) <= 0.01 * pointsRatio) return;
  const key = `${dev.udid}:${displayedFrameSize.width}x${displayedFrameSize.height}`;
  if (key === lastRemeasureKey) return;
  lastRemeasureKey = key;
  void refreshState(false, true).catch(() => {});
}

function clientToOverlayPoint(clientX: number, clientY: number): LogicalPoint {
  return clientToScreenPoint(clientX, clientY);
}

function formatInspectSummary(node: AxNode): string {
  const tag = node.identifier ? `#${node.identifier}` : node.label ? `"${node.label}"` : '';
  return `${node.type}${tag ? ` ${tag}` : ''} (${Math.round(node.frame.x)},${Math.round(node.frame.y)})`;
}

/** The frame takes presses (as edge touches) only while the live screen does. */
export function updateBezelTouchable() {
  const ready = Boolean(snapshot && (snapshot.demoMode || (snapshot.env.state === 'ready' && snapshot.activeDevice?.state === 'Booted')));
  $('bezel').classList.toggle('touchable', uiMode === 'live' && ready && showBezel);
}

export function setUiMode(next: 'live' | 'inspect' | 'annotate') {
  if (next !== 'live') {
    const ready =
      snapshot && (snapshot.demoMode || (snapshot.env.state === 'ready' && snapshot.activeDevice?.state === 'Booted'));
    if (!ready) {
      showToast('Boot a simulator first');
      return;
    }
  }

  uiMode = next;
  updateModel();  // Inspect and Annotate work on the flat screen
  resetInspectState();
  annotateStrokes = [];
  clearOverlay();
  if (next === 'live') requestKeyframe();

  $('pill-inspect').classList.toggle('active', next === 'inspect');
  $('pill-annotate').classList.toggle('active', next === 'annotate');
  overlayCanvas.classList.toggle('interactive', next !== 'live');

  const bar = $('mode-bar');
  const clearBtn = $('mode-clear');
  const refreshBtn = $('mode-refresh');
  if (next === 'live') {
    bar.classList.remove('visible');
    refreshBtn.style.display = 'none';
    clearBtn.style.display = 'none';
  } else if (next === 'inspect') {
    bar.classList.add('visible');
    refreshBtn.style.display = 'inline-block';
    clearBtn.style.display = 'none';
    $('mode-label').textContent = 'Inspect — loading UI tree…';
    $('mode-primary').textContent = 'Attach Element';
    void loadInspectTree();
  } else {
    bar.classList.add('visible');
    refreshBtn.style.display = 'none';
    clearBtn.style.display = 'inline-block';
    $('mode-label').textContent = 'Annotate — draw on frozen frame';
    $('mode-primary').textContent = 'Attach Screenshot';
  }
  updateBezelTouchable();
}

async function loadInspectTree(): Promise<void> {
  const targetUdid = snapshot?.activeUdid ?? null;
  if (!targetUdid) return;
  const reqSeq = ++inspectRequestSeq;
  $('mode-label').textContent = 'Inspect — loading UI tree…';

  try {
    const res: any = await app.callServerTool({
      name: 'app_inspect_point',
      arguments: { all: true, expectedUdid: targetUdid },
    });
    if (reqSeq !== inspectRequestSeq || uiMode !== 'inspect' || snapshot?.activeUdid !== targetUdid) {
      return;
    }
    if (res?.isError) {
      $('mode-label').textContent = 'Inspect unavailable';
      showToast(res?.content?.[0]?.text || 'Failed to inspect UI tree');
      return;
    }
    const sc = res?.structuredContent;
    if (!sc?.tree || sc.udid !== targetUdid) {
      $('mode-label').textContent = 'Inspect — no UI tree returned';
      return;
    }
    // From here the screen stays frozen (see isScreenFrozen) until Refresh or Done.
    inspectedTree = sc.tree as AxNode;
    inspectedTreeUdid = targetUdid;
    renderInspectOverlay();
    $('mode-label').textContent = INSPECT_IDLE_LABEL;

    // Reading the tree also lets the server measure the real screen size; pick it up if it changed.
    const root = inspectedTree.frame;
    const dims = getOverlayDimensions();
    if (root.x === 0 && root.y === 0 && (Math.abs(root.width - dims.width) > 1 || Math.abs(root.height - dims.height) > 1)) {
      void refreshState(false)
        .then(() => {
          if (uiMode === 'inspect') renderInspectOverlay();
        })
        .catch(() => {});
    }
  } catch (err: any) {
    if (reqSeq !== inspectRequestSeq || uiMode !== 'inspect') return;
    $('mode-label').textContent = 'Inspect unavailable';
    showToast(String(err?.message || err));
  }
}

/** The overlay's size in the app's points: it is drawn in points (see clearOverlay). */
let overlayPoints = { width: 393, height: 852 };

/**
 * Blanks the overlay for a redraw, with as many canvas pixels per point as it is shown with (at most 4), so boxes,
 * badges and strokes are sharp; drawing stays in points. The canvas is resized only when that size changes.
 */
function clearOverlay() {
  const dims = getOverlayDimensions();
  overlayPoints = dims;
  const shownWidth = isLandscape(screenOrientation()) ? currentScreenBox.height : currentScreenBox.width;
  const pixelsPerPoint = Math.min(4, Math.max(1, (shownWidth * currentScale * (window.devicePixelRatio || 1)) / dims.width));
  const width = Math.round(dims.width * pixelsPerPoint);
  const height = Math.round(dims.height * pixelsPerPoint);
  if (overlayCanvas.width !== width || overlayCanvas.height !== height) {
    overlayCanvas.width = width;
    overlayCanvas.height = height;
  }
  overlayCtx.setTransform(1, 0, 0, 1, 0, 0);
  overlayCtx.clearRect(0, 0, width, height);
  overlayCtx.setTransform(width / dims.width, 0, 0, height / dims.height, 0, 0);
}

function drawInspectBadge(node: AxNode, selected: boolean) {
  // Cap the name first: the shrink loop below measures once per removed character.
  const rawName = node.identifier ? `#${node.identifier}` : node.label ? `"${node.label}"` : '';
  const namePart = rawName.length > 60 ? `${rawName.slice(0, 59)}…` : rawName;
  const text = `${node.type}${namePart ? ` · ${namePart}` : ''} (${Math.round(node.frame.width)}×${Math.round(node.frame.height)})`;
  // Sized by the screen's short side, so the tag stays the same size in landscape.
  const fontSize = Math.max(11, Math.round(Math.min(overlayPoints.width, overlayPoints.height) * 0.028));
  overlayCtx.save();
  overlayCtx.font = `600 ${fontSize}px -apple-system, BlinkMacSystemFont, sans-serif`;
  const padX = 7;
  const badgeH = fontSize + 8;
  const maxW = Math.max(80, overlayPoints.width - 12);
  let display = text;
  while (display.length > 6 && overlayCtx.measureText(display).width + padX * 2 > maxW) {
    display = `${display.slice(0, -2)}…`;
  }
  const badgeW = Math.min(maxW, Math.ceil(overlayCtx.measureText(display).width) + padX * 2);
  const bx = Math.max(4, Math.min(overlayPoints.width - badgeW - 4, Math.round(node.frame.x)));
  const aboveY = Math.round(node.frame.y) - badgeH - 4;
  const by = aboveY >= 4 ? aboveY : Math.min(overlayPoints.height - badgeH - 4, Math.max(4, Math.round(node.frame.y) + 4));

  overlayCtx.fillStyle = selected ? '#1d4ed8' : '#2563eb';
  overlayCtx.beginPath();
  overlayCtx.roundRect(bx, by, badgeW, badgeH, 5);
  overlayCtx.fill();

  overlayCtx.fillStyle = '#ffffff';
  overlayCtx.textBaseline = 'middle';
  overlayCtx.fillText(display, bx + padX, by + badgeH / 2);
  overlayCtx.restore();
}

function renderInspectOverlay(includeHover = true) {
  clearOverlay();
  if (includeHover && hoveredAxNode && hoveredAxNode !== selectedAxNode) {
    const { x, y, width, height } = hoveredAxNode.frame;
    overlayCtx.save();
    overlayCtx.fillStyle = 'rgba(59, 130, 246, 0.14)';
    overlayCtx.strokeStyle = '#3b82f6';
    overlayCtx.lineWidth = 2;
    overlayCtx.setLineDash([6, 4]);
    overlayCtx.fillRect(x, y, width, height);
    overlayCtx.strokeRect(x, y, width, height);
    overlayCtx.restore();
  }
  if (selectedAxNode) {
    const { x, y, width, height } = selectedAxNode.frame;
    overlayCtx.save();
    overlayCtx.fillStyle = 'rgba(37, 99, 235, 0.22)';
    overlayCtx.strokeStyle = '#2563eb';
    overlayCtx.lineWidth = 3;
    overlayCtx.fillRect(x, y, width, height);
    overlayCtx.strokeRect(x, y, width, height);
    overlayCtx.restore();
  }
  const badgeNode = includeHover && hoveredAxNode ? hoveredAxNode : selectedAxNode;
  if (badgeNode) {
    drawInspectBadge(badgeNode, badgeNode === selectedAxNode);
  }
}

function redrawAnnotations() {
  clearOverlay();
  overlayCtx.strokeStyle = '#ef4444';
  overlayCtx.lineWidth = 4;
  overlayCtx.lineCap = 'round';
  overlayCtx.lineJoin = 'round';
  for (const stroke of annotateStrokes) {
    if (stroke.length < 2) continue;
    overlayCtx.beginPath();
    overlayCtx.moveTo(stroke[0].x, stroke[0].y);
    for (let i = 1; i < stroke.length; i++) {
      overlayCtx.lineTo(stroke[i].x, stroke[i].y);
    }
    overlayCtx.stroke();
  }
}

function stopAnnotateDraw() {
  annotateDrawing = false;
}

/** The screen as the app draws it (upright for the app, like `simctl io screenshot`), plus the overlay. */
async function captureCompositeBase64(includeOverlay: boolean): Promise<string> {
  const out = document.createElement('canvas');
  const panel = shownFramePanelSize() ?? { width: screenCanvas.width || 393, height: screenCanvas.height || 852 };
  const screen = screenOrientation();
  const quarter = isLandscape(screen);
  out.width = quarter ? panel.height : panel.width;
  out.height = quarter ? panel.width : panel.height;
  const ctx = out.getContext('2d')!;
  // The panel holds the app turned by minus its clockwise angle; turning back by that angle makes it upright.
  const frame = shownFrame();
  drawTurned(ctx, frame ? frame.source : screenCanvas, (frame?.turn ?? 0) + clockwiseDegrees(screen), out.width, out.height);
  if (includeOverlay) {
    ctx.drawImage(overlayCanvas, 0, 0, out.width, out.height);
  }
  const dataUrl = out.toDataURL('image/png');
  return dataUrl.slice(dataUrl.indexOf(',') + 1);
}

export async function attachScreenshotOrAnnotation(
  kind: 'screenshots' | 'annotations',
  includeOverlay: boolean,
  extraText?: string,
): Promise<boolean> {
  try {
    const dataBase64 = await captureCompositeBase64(includeOverlay);
    const saved: any = await app.callServerTool({
      name: 'app_save_annotation',
      arguments: { kind, mimeType: 'image/png', dataBase64 },
    });
    const uri = saved?.structuredContent?.uri;
    if (!uri) throw new Error('Failed to save capture');

    const dev = snapshot?.activeDevice;
    const label =
      extraText ||
      `[iOS Simulator] Attached ${kind === 'annotations' ? 'annotated screenshot' : 'screenshot'} from ${dev?.name || 'Simulator'}`;
    await app.updateModelContext({
      content: [
        { type: 'text', text: label },
        { type: 'resource_link', uri, name: uri.split('/').pop() || 'capture.png', mimeType: 'image/png' },
        { type: 'resource_link', uri: 'sim://state', name: 'simulator-state.json', mimeType: 'application/json' },
      ] as any,
    });
    showToast('Attached to chat context pill!');
    return true;
  } catch (err: any) {
    showToast(`Attach failed: ${err?.message || err}`);
    return false;
  }
}

/** Wires the Inspect and Annotate overlay and its buttons. The pane's entry calls this once at start. */
export function installInspectControls() {
  overlayCanvas.addEventListener('pointerdown', (e) => {
    const dev = snapshot?.activeDevice;
    if (!dev) return;

    if (uiMode === 'inspect') {
      if (!inspectedTree || inspectedTreeUdid !== snapshot?.activeUdid) {
        showToast('UI tree is still loading…');
        return;
      }
      const pt = clientToOverlayPoint(e.clientX, e.clientY);
      const node = hitTestAxNode(inspectedTree, pt.x, pt.y);
      if (!node) {
        showToast(`No element at (${pt.x}, ${pt.y}) pt`);
        return;
      }
      selectedAxNode = node;
      selectedAxCompact = formatAxTree(node, { maxDepth: 2 }).text || formatAxNodeLine(node);
      renderInspectOverlay();
      $('mode-label').textContent = formatInspectSummary(node);
    } else if (uiMode === 'annotate') {
      const pt = clientToOverlayPoint(e.clientX, e.clientY);
      annotateDrawing = true;
      annotateStrokes.push([pt]);
      try { overlayCanvas.setPointerCapture(e.pointerId); } catch {}
    }
  });

  overlayCanvas.addEventListener('pointermove', (e) => {
    const dev = snapshot?.activeDevice;
    if (!dev) return;

    if (uiMode === 'inspect') {
      if (!inspectedTree || inspectedTreeUdid !== snapshot?.activeUdid) return;
      const pt = clientToOverlayPoint(e.clientX, e.clientY);
      const hit = hitTestAxNode(inspectedTree, pt.x, pt.y);
      if (hit !== hoveredAxNode) {
        hoveredAxNode = hit;
        renderInspectOverlay();
        if (!selectedAxNode) {
          $('mode-label').textContent = hit ? formatInspectSummary(hit) : INSPECT_IDLE_LABEL;
        }
      }
      return;
    }

    if (uiMode !== 'annotate' || !annotateDrawing) return;
    const pt = clientToOverlayPoint(e.clientX, e.clientY);
    annotateStrokes[annotateStrokes.length - 1]?.push(pt);
    redrawAnnotations();
  });

  overlayCanvas.addEventListener('pointerleave', () => {
    if (uiMode !== 'inspect' || !hoveredAxNode) return;
    hoveredAxNode = null;
    renderInspectOverlay();
    if (!selectedAxNode) {
      $('mode-label').textContent = INSPECT_IDLE_LABEL;
    }
  });

  overlayCanvas.addEventListener('pointerup', stopAnnotateDraw);

  overlayCanvas.addEventListener('pointercancel', stopAnnotateDraw);

  overlayCanvas.addEventListener('lostpointercapture', stopAnnotateDraw);

  $('mode-primary').addEventListener('click', async () => {
    if (uiMode === 'inspect') {
      if (!selectedAxNode) {
        showToast('Click an element on the screen first');
        return;
      }
      renderInspectOverlay(false);
      const text = `[iOS Simulator Element]\n${selectedAxCompact}\nDevice: ${snapshot?.activeDevice?.name || 'Simulator'}`;
      const ok = await attachScreenshotOrAnnotation('annotations', true, text);
      if (ok) setUiMode('live');
    } else if (uiMode === 'annotate') {
      const ok = await attachScreenshotOrAnnotation('annotations', true);
      if (ok) setUiMode('live');
    }
  });

  $('mode-refresh').addEventListener('click', () => {
    if (uiMode !== 'inspect') return;
    // Dropping the tree unfreezes the screen, so the picture catches up while the new tree loads.
    resetInspectState();
    clearOverlay();
    requestKeyframe();
    void loadInspectTree();
  });

  $('mode-clear').addEventListener('click', () => {
    annotateStrokes = [];
    clearOverlay();
  });

  $('mode-exit').addEventListener('click', () => setUiMode('live'));
}
