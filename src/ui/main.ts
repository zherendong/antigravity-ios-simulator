import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import type { AppSnapshot, AxNode, LogEntry } from '../shared/types.js';
import { classifyGesture, clientToDevicePoint, getEffectiveScreenDimensions, type LogicalPoint } from './input-mapper.js';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const screenCanvas = $<HTMLCanvasElement>('screen');
const screenCtx = screenCanvas.getContext('2d')!;
const overlayCanvas = $<HTMLCanvasElement>('overlay');
const overlayCtx = overlayCanvas.getContext('2d')!;

const app = new App({ name: 'iOS Simulator', version: '0.1.0' }, {});

let snapshot: AppSnapshot | null = null;
let ws: WebSocket | null = null;
let wsFramesInSec = 0;
let rendering = false;
let latestBlob: Blob | null = null;
let fallbackTimer: number | null = null;
let pollEnvTimer: number | null = null;
let zoomFactor: number | 'fit' = 'fit';
let showBezel = true;
let uiMode: 'live' | 'inspect' | 'annotate' = 'live';
let selectedAxNode: AxNode | null = null;
let selectedAxCompact: string | null = null;
let logs: LogEntry[] = [];
let toastTimer: number | null = null;
let cmdSeq = 0;

function showToast(msg: string) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el.classList.remove('show'), 2200);
}

function escapeHtml(s: string): string {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// --- Frame decoding ---
async function drawImageBlob(blob: Blob) {
  latestBlob = blob;
  if (rendering) return;
  rendering = true;
  while (latestBlob) {
    const next = latestBlob;
    latestBlob = null;
    try {
      const bmp = await createImageBitmap(next);
      if (screenCanvas.width !== bmp.width || screenCanvas.height !== bmp.height) {
        screenCanvas.width = bmp.width;
        screenCanvas.height = bmp.height;
      }
      screenCtx.drawImage(bmp, 0, 0);
      bmp.close();
      wsFramesInSec++;
    } catch {}
  }
  rendering = false;
}

function stopTransport() {
  if (ws) {
    try { ws.close(); } catch {}
    ws = null;
  }
  if (fallbackTimer) {
    window.clearInterval(fallbackTimer);
    fallbackTimer = null;
  }
  $('fps-badge').style.display = 'none';
}

function startFallbackPoll() {
  if (fallbackTimer) return;
  let busy = false;
  fallbackTimer = window.setInterval(async () => {
    if (busy || document.hidden || uiMode === 'annotate') return;
    busy = true;
    try {
      const res: any = await app.callServerTool({ name: 'app_next_frame', arguments: {} });
      const sc = res?.structuredContent;
      if (sc?.ok && sc.dataBase64) {
        const bytes = Uint8Array.from(atob(sc.dataBase64), (c) => c.charCodeAt(0));
        await drawImageBlob(new Blob([bytes], { type: sc.mimeType || 'image/jpeg' }));
      }
    } catch {}
    busy = false;
  }, 100);
}

function startTransport() {
  stopTransport();
  if (!snapshot || document.hidden) return;
  const ready = snapshot.demoMode || (snapshot.env.state === 'ready' && snapshot.activeDevice?.state === 'Booted');
  if (!ready || !snapshot.wsUrl) return;

  try {
    const sock = new WebSocket(snapshot.wsUrl);
    sock.binaryType = 'arraybuffer';
    ws = sock;

    sock.onopen = () => {
      $('fps-badge').style.display = 'inline-block';
    };

    sock.onmessage = (ev) => {
      if (typeof ev.data === 'string') {
        try {
          const msg = JSON.parse(ev.data);
          if (msg.type === 'log' && msg.entry) {
            appendLog(msg.entry);
          } else if (msg.type === 'ack' && !msg.ok && msg.error) {
            showToast(msg.error);
          } else if (msg.type === 'state_changed') {
            void refreshState(false);
          }
        } catch {}
        return;
      }
      if (uiMode === 'annotate') return; // freeze screen during annotation
      const view = new Uint8Array(ev.data);
      if (view.length < 2) return;
      const mime = view[0] === 2 ? 'image/png' : view[0] === 3 ? 'image/bmp' : 'image/jpeg';
      void drawImageBlob(new Blob([view.subarray(1)], { type: mime }));
    };

    sock.onerror = () => {
      // Seamlessly fall back to zero-CSP tools/call streaming
      if (ws === sock) {
        try { sock.close(); } catch {}
        ws = null;
        startFallbackPoll();
      }
    };
  } catch {
    startFallbackPoll();
  }
}

window.setInterval(() => {
  if (ws && ws.readyState === WebSocket.OPEN) {
    $('fps-badge').textContent = `${wsFramesInSec} fps`;
  }
  wsFramesInSec = 0;
}, 1000);

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    stopTransport();
  } else {
    startTransport();
  }
});

// --- Setup Wizard (5-state auto-polling) ---
function renderSetupWizard(snap: AppSnapshot) {
  const env = snap.env;
  const container = $('setup-screen');
  const xcodeDone = env.xcodeInstalled;
  const selectDone = env.state === 'runtime_missing' || env.state === 'ready';
  const runtimeDone = env.state === 'ready';

  let primaryBtnHtml = `<button id="setup-primary" class="primary-btn">Open Mac App Store</button>`;
  if (env.state === 'xcode_not_selected' || env.state === 'runtime_missing') {
    primaryBtnHtml = `<button id="setup-primary" class="primary-btn">Re-check Environment</button>`;
  } else if (env.state === 'non_macos') {
    primaryBtnHtml = `<button id="setup-primary" class="primary-btn">Launch Demo Mode</button>`;
  }

  container.innerHTML = `
    <div>
      <div class="setup-head">
        <h1>Set up the iOS simulator</h1>
        <p>${escapeHtml(env.message)}</p>
      </div>
      <div class="step-list">
        <div class="step-item">
          <span class="step-dot ${xcodeDone ? 'done' : ''}">${xcodeDone ? '✓' : ''}</span>
          <div>
            <div class="step-title">Install Xcode</div>
            <div class="step-desc">${xcodeDone ? `Found at ${escapeHtml(env.xcodePath || 'Xcode.app')}` : 'Free from the Mac App Store.'}</div>
          </div>
        </div>
        <div class="step-item ${!xcodeDone ? 'muted' : ''}">
          <span class="step-dot ${selectDone ? 'done' : ''}">${selectDone ? '✓' : ''}</span>
          <div>
            <div class="step-title">Select Xcode Developer Tools</div>
            <div class="step-desc">${selectDone ? 'Active developer directory configured.' : 'Available once Xcode is installed.'}</div>
            ${env.commands.selectXcode ? `<div class="cmd-chip" data-copy="${escapeHtml(env.commands.selectXcode)}">📋 ${escapeHtml(env.commands.selectXcode)}</div>` : ''}
          </div>
        </div>
        <div class="step-item ${!selectDone ? 'muted' : ''}">
          <span class="step-dot ${runtimeDone ? 'done' : ''}">${runtimeDone ? '✓' : ''}</span>
          <div>
            <div class="step-title">Install iOS Simulator Runtime</div>
            <div class="step-desc">${runtimeDone ? `${env.iosRuntimesCount} runtime(s) ready.` : 'Download an iOS runtime via Xcode or CLI.'}</div>
            ${env.commands.downloadRuntime ? `<div class="cmd-chip" data-copy="${escapeHtml(env.commands.downloadRuntime)}">📋 ${escapeHtml(env.commands.downloadRuntime)}</div>` : ''}
          </div>
        </div>
        <div class="step-item">
          <span class="step-dot ${env.axeInstalled ? 'done' : ''}">${env.axeInstalled ? '✓' : ''}</span>
          <div>
            <div class="step-title">Optional: AXe Interactive Driver</div>
            <div class="step-desc">${env.axeInstalled ? 'AXe detected (direct touch & UI tree enabled).' : 'Unlocks 30fps live touch & DevTools element picker.'}</div>
            ${env.commands.installAxe ? `<div class="cmd-chip" data-copy="${escapeHtml(env.commands.installAxe)}">📋 ${escapeHtml(env.commands.installAxe)}</div>` : ''}
          </div>
        </div>
      </div>
      <div class="setup-poll">Checking automatically every 3 seconds…</div>
    </div>
    <div class="setup-foot">
      ${primaryBtnHtml}
      ${env.state !== 'non_macos' ? `<button id="setup-demo" class="secondary-btn">Preview in Demo Mode (No Xcode)</button>` : ''}
    </div>
  `;

  container.querySelectorAll<HTMLElement>('[data-copy]').forEach((el) => {
    el.addEventListener('click', async () => {
      const cmd = el.dataset.copy || '';
      try {
        await navigator.clipboard.writeText(cmd);
        showToast('Command copied to clipboard');
      } catch {
        showToast(cmd);
      }
    });
  });

  const primary = document.getElementById('setup-primary');
  primary?.addEventListener('click', async () => {
    if (env.state === 'xcode_missing') {
      await app.openLink({ url: 'https://apps.apple.com/app/xcode/id497799835' });
    } else if (env.state === 'non_macos') {
      await toggleDemoMode(true);
    } else {
      await refreshState(true);
      showToast('Environment re-checked');
    }
  });

  document.getElementById('setup-demo')?.addEventListener('click', () => void toggleDemoMode(true));
}

// --- Render full UI from AppSnapshot ---
function applySnapshot(next: AppSnapshot) {
  snapshot = next;
  zoomFactor = next.prefs.zoom ?? zoomFactor;
  showBezel = next.prefs.showBezel ?? showBezel;

  // Capability badge
  const badge = $('cap-badge');
  badge.className = `badge ${next.capabilities.kind}`;
  badge.textContent = next.capabilities.label;
  $('menu-demo-btn').textContent = next.demoMode ? 'Exit Demo Mode' : 'Switch to Demo Mode';

  // Device selector
  const sel = $<HTMLSelectElement>('device-select');
  if (next.devices.length === 0) {
    sel.innerHTML = `<option value="">Choose simulator</option>`;
  } else {
    sel.innerHTML = next.devices
      .map(
        (d) =>
          `<option value="${escapeHtml(d.udid)}" ${d.udid === next.activeUdid ? 'selected' : ''}>${escapeHtml(d.name)} · ${escapeHtml(d.runtime)}${d.state === 'Booted' ? ' ●' : ''}</option>`,
      )
      .join('');
  }

  const dev = next.activeDevice;
  const bootBtn = $('btn-boot');
  bootBtn.style.display = dev && dev.state !== 'Booted' ? 'inline-flex' : 'none';

  // Orientation & Bezel
  const bezel = $('bezel');
  bezel.classList.toggle('frameless', !showBezel);
  bezel.classList.toggle('landscape', dev?.orientation === 'landscape');
  applyZoom();

  // Setup screen vs live canvas
  const needsSetup = !next.demoMode && next.env.state !== 'ready';
  const setupEl = $('setup-screen');
  if (needsSetup) {
    setupEl.style.display = 'flex';
    renderSetupWizard(next);
    stopTransport();
    ensureEnvPolling();
  } else {
    setupEl.style.display = 'none';
    stopEnvPolling();
    startTransport();
    void loadInitialLogs();
  }
}

function applyZoom() {
  const bezel = $('bezel');
  if (zoomFactor === 'fit') {
    const stage = $('stage');
    const isLand = snapshot?.activeDevice?.orientation === 'landscape';
    const baseW = isLand ? 564 : 304;
    const baseH = isLand ? 274 : 630;
    const availW = Math.max(200, stage.clientWidth - 32);
    const availH = Math.max(260, stage.clientHeight - 96);
    const scale = Math.min(1.15, Math.max(0.45, Math.min(availW / baseW, availH / baseH)));
    bezel.style.transform = `scale(${scale.toFixed(3)})`;
  } else {
    bezel.style.transform = `scale(${zoomFactor})`;
  }
}

window.addEventListener('resize', () => {
  if (zoomFactor === 'fit') applyZoom();
});

function ensureEnvPolling() {
  if (pollEnvTimer) return;
  pollEnvTimer = window.setInterval(() => {
    if (!document.hidden && snapshot && !snapshot.demoMode && snapshot.env.state !== 'ready') {
      void refreshState(true);
    }
  }, 3000);
}

function stopEnvPolling() {
  if (pollEnvTimer) {
    window.clearInterval(pollEnvTimer);
    pollEnvTimer = null;
  }
}

async function refreshState(refreshEnv: boolean) {
  const res: any = await app.callServerTool({ name: 'app_state', arguments: { refreshEnv } });
  if (res?.structuredContent) {
    applySnapshot(res.structuredContent as AppSnapshot);
  }
}

async function toggleDemoMode(enabled: boolean) {
  const res: any = await app.callServerTool({ name: 'app_toggle_demo', arguments: { enabled } });
  if (res?.structuredContent) {
    applySnapshot(res.structuredContent as AppSnapshot);
    showToast(enabled ? 'Demo Mode enabled' : 'Returned to live macOS environment');
  }
}

// --- Live Canvas Pointer Gestures (with full pointercancel / lostpointercapture / blur cleanup) ---
let activePointerId: number | null = null;
let pointerDownPt: LogicalPoint | null = null;
let pointerDownTs = 0;

function resetLivePointer() {
  if (activePointerId !== null) {
    try { screenCanvas.releasePointerCapture(activePointerId); } catch {}
    activePointerId = null;
  }
  pointerDownPt = null;
}

function getLogicalPoint(e: PointerEvent): LogicalPoint | null {
  const dev = snapshot?.activeDevice;
  if (!dev) return null;
  const rect = screenCanvas.getBoundingClientRect();
  return clientToDevicePoint(e.clientX, e.clientY, rect, dev.screenPoints, dev.orientation);
}

screenCanvas.addEventListener('pointerdown', (e) => {
  if (uiMode !== 'live' || e.button !== 0) return;
  const pt = getLogicalPoint(e);
  if (!pt) return;
  activePointerId = e.pointerId;
  pointerDownPt = pt;
  pointerDownTs = performance.now();
  try { screenCanvas.setPointerCapture(e.pointerId); } catch {}
});

screenCanvas.addEventListener('pointerup', (e) => {
  if (uiMode !== 'live' || activePointerId !== e.pointerId || !pointerDownPt) return;
  const endPt = getLogicalPoint(e) ?? pointerDownPt;
  const elapsed = performance.now() - pointerDownTs;
  const gesture = classifyGesture(pointerDownPt, endPt, elapsed);
  resetLivePointer();

  if (ws && ws.readyState === WebSocket.OPEN) {
    cmdSeq++;
    if (gesture.kind === 'tap') {
      ws.send(JSON.stringify({ type: 'tap', seq: cmdSeq, x: gesture.pt.x, y: gesture.pt.y, clientTs: performance.now() }));
    } else {
      ws.send(
        JSON.stringify({
          type: 'swipe',
          seq: cmdSeq,
          fromX: gesture.from.x,
          fromY: gesture.from.y,
          toX: gesture.to.x,
          toY: gesture.to.y,
          durationMs: gesture.durationMs,
          clientTs: performance.now(),
        }),
      );
    }
  }
});

screenCanvas.addEventListener('pointercancel', resetLivePointer);
screenCanvas.addEventListener('lostpointercapture', () => {
  activePointerId = null;
  pointerDownPt = null;
});
window.addEventListener('blur', resetLivePointer);

// Keyboard forwarding when pane is focused in live mode
window.addEventListener('keydown', (e) => {
  if (uiMode !== 'live' || !ws || ws.readyState !== WebSocket.OPEN) return;
  if (document.activeElement && ['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement.tagName)) return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key.length === 1) {
    cmdSeq++;
    ws.send(JSON.stringify({ type: 'type', seq: cmdSeq, text: e.key }));
  } else if (['Backspace', 'Enter', 'Tab', 'Escape'].includes(e.key)) {
    cmdSeq++;
    ws.send(JSON.stringify({ type: 'key', seq: cmdSeq, key: e.key }));
  }
});

// --- Inspect Mode (DevTools Element Picker) & Annotate Mode ---
let annotateDrawing = false;
let annotateStrokes: Array<Array<{ x: number; y: number }>> = [];

function setUiMode(next: 'live' | 'inspect' | 'annotate') {
  uiMode = next;
  selectedAxNode = null;
  selectedAxCompact = null;
  annotateStrokes = [];
  clearOverlay();

  $('pill-inspect').classList.toggle('active', next === 'inspect');
  $('pill-annotate').classList.toggle('active', next === 'annotate');
  overlayCanvas.classList.toggle('interactive', next !== 'live');

  const bar = $('mode-bar');
  const clearBtn = $('mode-clear');
  if (next === 'live') {
    bar.classList.remove('visible');
  } else if (next === 'inspect') {
    bar.classList.add('visible');
    clearBtn.style.display = 'none';
    $('mode-label').textContent = 'Inspect — click any element';
    $('mode-primary').textContent = 'Attach Element';
  } else {
    bar.classList.add('visible');
    clearBtn.style.display = 'inline-block';
    $('mode-label').textContent = 'Annotate — draw on frozen frame';
    $('mode-primary').textContent = 'Attach Screenshot';
  }
}

function clearOverlay() {
  const dev = snapshot?.activeDevice;
  const dims = dev ? getEffectiveScreenDimensions(dev.screenPoints, dev.orientation) : { width: 393, height: 852 };
  overlayCanvas.width = dims.width;
  overlayCanvas.height = dims.height;
  overlayCtx.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height);
}

function drawInspectedNode(node: AxNode) {
  clearOverlay();
  const { x, y, width, height } = node.frame;
  overlayCtx.fillStyle = 'rgba(37, 99, 235, 0.22)';
  overlayCtx.strokeStyle = '#3b82f6';
  overlayCtx.lineWidth = 3;
  overlayCtx.fillRect(x, y, width, height);
  overlayCtx.strokeRect(x, y, width, height);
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

overlayCanvas.addEventListener('pointerdown', async (e) => {
  const dev = snapshot?.activeDevice;
  if (!dev) return;
  const rect = overlayCanvas.getBoundingClientRect();
  const pt = clientToDevicePoint(e.clientX, e.clientY, rect, dev.screenPoints, dev.orientation);

  if (uiMode === 'inspect') {
    try {
      const res: any = await app.callServerTool({
        name: 'app_inspect_point',
        arguments: { x: pt.x, y: pt.y },
      });
      const node = res?.structuredContent?.node as AxNode | null;
      if (!node) {
        showToast(`No element at (${pt.x}, ${pt.y}) pt`);
        return;
      }
      selectedAxNode = node;
      selectedAxCompact = res?.structuredContent?.compact || node.type;
      drawInspectedNode(node);
      $('mode-label').textContent = `${node.type} ${node.identifier ? `#${node.identifier}` : node.label || ''} (${Math.round(node.frame.x)},${Math.round(node.frame.y)})`;
    } catch (err: any) {
      showToast(String(err?.message || err));
    }
  } else if (uiMode === 'annotate') {
    annotateDrawing = true;
    annotateStrokes.push([pt]);
    try { overlayCanvas.setPointerCapture(e.pointerId); } catch {}
  }
});

overlayCanvas.addEventListener('pointermove', (e) => {
  if (uiMode !== 'annotate' || !annotateDrawing) return;
  const dev = snapshot?.activeDevice;
  if (!dev) return;
  const pt = clientToDevicePoint(e.clientX, e.clientY, overlayCanvas.getBoundingClientRect(), dev.screenPoints, dev.orientation);
  annotateStrokes[annotateStrokes.length - 1]?.push(pt);
  redrawAnnotations();
});

function stopAnnotateDraw() {
  annotateDrawing = false;
}
overlayCanvas.addEventListener('pointerup', stopAnnotateDraw);
overlayCanvas.addEventListener('pointercancel', stopAnnotateDraw);
overlayCanvas.addEventListener('lostpointercapture', stopAnnotateDraw);

async function captureCompositeBase64(includeOverlay: boolean): Promise<string> {
  const out = document.createElement('canvas');
  out.width = screenCanvas.width || 393;
  out.height = screenCanvas.height || 852;
  const ctx = out.getContext('2d')!;
  ctx.drawImage(screenCanvas, 0, 0, out.width, out.height);
  if (includeOverlay) {
    ctx.drawImage(overlayCanvas, 0, 0, out.width, out.height);
  }
  const dataUrl = out.toDataURL('image/png');
  return dataUrl.slice(dataUrl.indexOf(',') + 1);
}

async function attachScreenshotOrAnnotation(kind: 'screenshots' | 'annotations', includeOverlay: boolean, extraText?: string) {
  try {
    const dataBase64 = await captureCompositeBase64(includeOverlay);
    const saved: any = await app.callServerTool({
      name: 'app_save_annotation',
      arguments: { kind, mimeType: 'image/png', dataBase64 },
    });
    const uri = saved?.structuredContent?.uri;
    if (!uri) throw new Error('Failed to save capture');

    const dev = snapshot?.activeDevice;
    const label = extraText || `[iOS Simulator] Attached ${kind === 'annotations' ? 'annotated screenshot' : 'screenshot'} from ${dev?.name || 'Simulator'}`;
    await app.updateModelContext({
      content: [
        { type: 'text', text: label },
        { type: 'resource_link', uri, name: uri.split('/').pop() || 'capture.png', mimeType: 'image/png' },
        { type: 'resource_link', uri: 'sim://state', name: 'simulator-state.json', mimeType: 'application/json' },
      ] as any,
    });
    showToast('Attached to chat context pill!');
  } catch (err: any) {
    showToast(`Attach failed: ${err?.message || err}`);
  }
}

$('mode-primary').addEventListener('click', async () => {
  if (uiMode === 'inspect') {
    if (!selectedAxNode) {
      showToast('Click an element on the screen first');
      return;
    }
    const text = `[iOS Simulator Element]\n${selectedAxCompact}\nDevice: ${snapshot?.activeDevice?.name || 'Simulator'}`;
    await attachScreenshotOrAnnotation('annotations', true, text);
    setUiMode('live');
  } else if (uiMode === 'annotate') {
    await attachScreenshotOrAnnotation('annotations', true);
    setUiMode('live');
  }
});

$('mode-clear').addEventListener('click', () => {
  annotateStrokes = [];
  clearOverlay();
});

$('mode-exit').addEventListener('click', () => setUiMode('live'));

// --- Logs Drawer ---
function appendLog(entry: LogEntry) {
  logs.push(entry);
  if (logs.length > 300) logs.splice(0, logs.length - 300);
  if ($('log-drawer').classList.contains('open')) {
    renderLogs();
  }
}

function renderLogs() {
  const filter = ($<HTMLInputElement>('log-filter').value || '').toLowerCase();
  const filtered = filter
    ? logs.filter((l) => l.process.toLowerCase().includes(filter) || l.message.toLowerCase().includes(filter))
    : logs;
  const body = $('log-body');
  body.innerHTML = filtered
    .slice(-120)
    .map((l) => `<div class="log-line ${l.level}">${escapeHtml(`${l.ts} [${l.process}] ${l.message}`)}</div>`)
    .join('');
  body.scrollTop = body.scrollHeight;
}

async function loadInitialLogs() {
  try {
    const res: any = await app.callServerTool({ name: 'app_logs', arguments: { limit: 100 } });
    if (Array.isArray(res?.structuredContent?.entries)) {
      logs = res.structuredContent.entries;
      renderLogs();
    }
  } catch {}
}

$('log-filter').addEventListener('input', renderLogs);
$('btn-close-logs').addEventListener('click', () => {
  $('log-drawer').classList.remove('open');
  $('pill-logs').classList.remove('active');
});
$('btn-attach-logs').addEventListener('click', async () => {
  try {
    await app.updateModelContext({
      content: [
        { type: 'text', text: `[iOS Simulator] Attached recent console logs from ${snapshot?.activeDevice?.name || 'Simulator'}` },
        { type: 'resource_link', uri: 'sim://logs/recent.txt', name: 'recent-logs.txt', mimeType: 'text/plain' },
      ] as any,
    });
    showToast('Recent logs attached to chat!');
  } catch (err: any) {
    showToast(`Failed: ${err?.message || err}`);
  }
});

// --- Menus & Floating Pill Actions ---
document.querySelectorAll<HTMLButtonElement>('[data-menu]').forEach((btn) => {
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    const id = btn.dataset.menu!;
    document.querySelectorAll('.dropdown').forEach((d) => {
      if (d.id !== id) d.classList.remove('open');
    });
    $(id).classList.toggle('open');
  });
});

document.addEventListener('click', () => {
  document.querySelectorAll('.dropdown').forEach((d) => d.classList.remove('open'));
});

document.querySelectorAll<HTMLButtonElement>('[data-act]').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const act = btn.dataset.act!;
    if (act === 'appearance-dark' || act === 'appearance-light') {
      const appearance = act === 'appearance-dark' ? 'dark' : 'light';
      const res: any = await app.callServerTool({ name: 'app_control', arguments: { action: 'appearance', payload: { appearance } } });
      if (res?.structuredContent) applySnapshot(res.structuredContent);
      showToast(`Appearance set to ${appearance}`);
    } else if (act === 'statusbar-clean') {
      await app.callServerTool({
        name: 'app_control',
        arguments: { action: 'status_bar', payload: { time: '9:41', batteryLevel: 100, batteryState: 'charged', wifiBars: 3 } },
      });
      showToast('Status bar set to 9:41');
    } else if (act === 'rotate') {
      const res: any = await app.callServerTool({ name: 'app_control', arguments: { action: 'rotate' } });
      if (res?.structuredContent) applySnapshot(res.structuredContent);
    } else if (act === 'shutdown') {
      const res: any = await app.callServerTool({ name: 'app_control', arguments: { action: 'shutdown' } });
      if (res?.structuredContent) applySnapshot(res.structuredContent);
      showToast('Simulator shut down');
    } else if (act === 'toggle-demo') {
      await toggleDemoMode(!snapshot?.demoMode);
    } else if (act === 'zoom-fit') {
      zoomFactor = 'fit';
      applyZoom();
    } else if (act === 'zoom-100') {
      zoomFactor = 1;
      applyZoom();
    } else if (act === 'toggle-bezel') {
      showBezel = !showBezel;
      $('bezel').classList.toggle('frameless', !showBezel);
      await app.callServerTool({ name: 'app_control', arguments: { action: 'save_prefs', payload: { showBezel } } });
    } else if (act === 'toggle-logs') {
      $('log-drawer').classList.toggle('open');
      $('pill-logs').classList.toggle('active', $('log-drawer').classList.contains('open'));
      renderLogs();
    } else if (act === 'copy-state') {
      await navigator.clipboard.writeText(JSON.stringify(snapshot, null, 2));
      showToast('State JSON copied');
    } else if (act === 'attach-state') {
      await app.updateModelContext({
        content: [
          { type: 'text', text: `[iOS Simulator] Attached current state (${snapshot?.activeDevice?.name || 'none'})` },
          { type: 'resource_link', uri: 'sim://state', name: 'simulator-state.json', mimeType: 'application/json' },
        ] as any,
      });
      showToast('Simulator state pill attached');
    }
  });
});

$<HTMLSelectElement>('device-select').addEventListener('change', async (e) => {
  const udid = (e.target as HTMLSelectElement).value;
  if (!udid) return;
  const res: any = await app.callServerTool({ name: 'app_select_device', arguments: { udid, boot: true } });
  if (res?.structuredContent) applySnapshot(res.structuredContent);
});

$('btn-boot').addEventListener('click', async () => {
  if (!snapshot?.activeUdid) return;
  showToast('Booting simulator…');
  const res: any = await app.callServerTool({
    name: 'app_select_device',
    arguments: { udid: snapshot.activeUdid, boot: true },
  });
  if (res?.structuredContent) applySnapshot(res.structuredContent);
});

$('btn-zoom-out').addEventListener('click', () => {
  zoomFactor = Math.max(0.5, (typeof zoomFactor === 'number' ? zoomFactor : 0.85) - 0.15);
  applyZoom();
});
$('btn-zoom-in').addEventListener('click', () => {
  zoomFactor = Math.min(1.6, (typeof zoomFactor === 'number' ? zoomFactor : 0.85) + 0.15);
  applyZoom();
});
$('btn-zoom-fit').addEventListener('click', () => { zoomFactor = 'fit'; applyZoom(); });
$('btn-zoom-100').addEventListener('click', () => { zoomFactor = 1; applyZoom(); });

$('pill-home').addEventListener('click', async () => {
  if (ws && ws.readyState === WebSocket.OPEN) {
    cmdSeq++;
    ws.send(JSON.stringify({ type: 'button', seq: cmdSeq, button: 'home' }));
  } else {
    await app.callServerTool({ name: 'app_control', arguments: { action: 'button', payload: { button: 'home' } } });
  }
});

$('pill-rotate').addEventListener('click', async () => {
  const res: any = await app.callServerTool({ name: 'app_control', arguments: { action: 'rotate' } });
  if (res?.structuredContent) applySnapshot(res.structuredContent);
});

$('pill-shot').addEventListener('click', () => void attachScreenshotOrAnnotation('screenshots', false));
$('pill-inspect').addEventListener('click', () => setUiMode(uiMode === 'inspect' ? 'live' : 'inspect'));
$('pill-annotate').addEventListener('click', () => setUiMode(uiMode === 'annotate' ? 'live' : 'annotate'));
$('pill-logs').addEventListener('click', () => {
  const open = $('log-drawer').classList.toggle('open');
  $('pill-logs').classList.toggle('active', open);
  if (open) void loadInitialLogs();
});

// --- MCP App SDK Lifecycle (register BEFORE connect!) ---
app.ontoolresult = (result: any) => {
  const sc = result?.structuredContent;
  if (sc && sc.env && sc.capabilities) {
    applySnapshot(sc as AppSnapshot);
  }
};

app.onhostcontextchanged = (ctx: any) => {
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function init() {
  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  // Ensure initial state populates even if opened without prior result
  if (!snapshot) {
    await refreshState(false);
  }
}

void init();
