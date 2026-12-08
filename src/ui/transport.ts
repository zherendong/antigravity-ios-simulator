// The connection to the server: its WebSocket, polling frames over MCP when that is unavailable, and
// reconnecting.

import type { FoldScreen } from '../shared/types.js';
import { $, showToast } from './dom.js';
import { app } from './host.js';
import { applyServerState, refreshState, snapshot } from './session.js';
import { displayedFrameUdid, drawImageFrame, forgetShownFrame } from './frames.js';
import { closeVideoDecoders, configureVideo, decodeVideoChunk, h264Supported } from './video.js';
import { applyOrientationReport, reportViewScaleAfresh } from './layout.js';
import { followHinge, paneFolding } from './fold.js';
import { resetLivePointer } from './touch.js';
import { isScreenFrozen } from './inspect.js';
import { appendLogs, loadInitialLogs } from './logs.js';

/** After the WebSocket drops (for example the launcher swapped in an updated server), try to reconnect. */
let reconnectTimer: number | null = null;

let reconnectDelayMs = 1000;

const textDecoder = new TextDecoder();

export let ws: WebSocket | null = null;

export let wsUrlPrivate: string | null = null;

let wsIntentionalClose = false;

export let transportGen = 0;

export let fallbackTimer: number | null = null;

let cmdSeq = 0;

/** The next command number for messages over the WebSocket. */
export function nextCmdSeq(): number {
  return ++cmdSeq;
}

export function setWsUrl(url: string) {
  wsUrlPrivate = url;
}

/** Frames and answers on their way belong to an older transport from now on (the device changed). */
export function bumpTransportGen() {
  transportGen++;
}

export function stopTransport() {
  transportGen++;
  forgetShownFrame();
  closeVideoDecoders();
  wsIntentionalClose = true;
  if (ws) {
    try { ws.close(); } catch {}
    ws = null;
  }
  if (fallbackTimer) {
    window.clearTimeout(fallbackTimer);
    fallbackTimer = null;
  }
  resetLivePointer();
  $('fps-badge').style.display = 'none';
}

/** Polling for frames over MCP (no WebSocket): this often while the screen changes, up to POLL_IDLE_MS while it does not. */
const POLL_MS = 200;

const POLL_IDLE_MS = 1000;

function startFallbackPoll() {
  if (fallbackTimer) return;
  const pollGen = ++transportGen;
  forgetShownFrame(true);
  $('fps-badge').style.display = 'inline-block';
  // Each poll is a screenshot (hundreds of kilobytes), so polls come every POLL_MS while the screen changes, and
  // further apart, up to POLL_IDLE_MS, while it does not.
  let wait = POLL_MS;
  let lastData = '';
  let lastUdid = '';
  const poll = async () => {
    if (pollGen !== transportGen) return;
    if (!document.hidden && !isScreenFrozen()) {
      try {
        const res: any = await app.callServerTool({ name: 'app_next_frame', arguments: {} });
        const sc = res?.structuredContent;
        if (pollGen === transportGen && sc?.ok && sc.dataBase64 && sc.udid) {
          const frameUdid = String(sc.udid);
          // Another simulator's picture: the pane's state is out of date (read once, not on every poll).
          if (frameUdid !== lastUdid && snapshot?.activeUdid && frameUdid !== snapshot.activeUdid) void refreshState(false);
          const same = frameUdid === lastUdid && sc.dataBase64 === lastData;
          lastUdid = frameUdid;
          lastData = sc.dataBase64;
          wait = same ? Math.min(POLL_IDLE_MS, wait * 2) : POLL_MS;
          if (!same) {
            const bytes = Uint8Array.from(atob(sc.dataBase64), (c) => c.charCodeAt(0));
            await drawImageFrame(pollGen, frameUdid, new Blob([bytes], { type: sc.mimeType || 'image/jpeg' }));
          }
        }
      } catch {}
    }
    if (pollGen === transportGen) fallbackTimer = window.setTimeout(poll, wait);
  };
  fallbackTimer = window.setTimeout(poll, 0);
}

/**
 * Asks the server for its current state (a restarted server has a new WebSocket address and token) and
 * reconnects, backing off up to 30 s while it is unreachable. Frames keep coming over MCP meanwhile.
 */
function scheduleReconnect() {
  if (reconnectTimer !== null) return;
  reconnectTimer = window.setTimeout(async () => {
    reconnectTimer = null;
    if (ws || document.hidden) return;
    await refreshState(false).catch(() => {});
    if (!ws) startTransport();
    if (!ws) {
      reconnectDelayMs = Math.min(reconnectDelayMs * 2, 30_000);
      scheduleReconnect();
    }
  }, reconnectDelayMs);
}

export function startTransport() {
  stopTransport();
  if (!snapshot || document.hidden) return;
  // Connected for a device that is still booting too: the server says when it is up (and sends no video until then).
  const ready = snapshot.demoMode || (snapshot.env.state === 'ready' && Boolean(snapshot.activeDevice));
  if (!ready) return;

  const url = wsUrlPrivate || snapshot.wsUrl;
  if (!url) {
    startFallbackPoll();
    return;
  }

  wsIntentionalClose = false;
  const wsGen = ++transportGen;
  try {
    serverSupportsTouch = false;
    serverSupportsTwoFingers = false;
    serverSupportsHinge = false;
    serverSupportsViewScale = false;
    // A pane that decodes H.264 draws both of a foldable's screens from their own streams; log lines come in batches,
    // and the server's state as it changes.
    const sock = new WebSocket(`${url}${h264Supported ? '&video=h264&screens=both' : ''}&logs=batched&state=push`);
    sock.binaryType = 'arraybuffer';
    ws = sock;

    sock.onopen = () => {
      reconnectDelayMs = 1000;
      if (ws === sock) {
        $('fps-badge').style.display = 'inline-block';
      }
    };

    sock.onmessage = (ev) => {
      if (ws !== sock || wsGen !== transportGen) return;
      if (typeof ev.data === 'string') {
        try {
          const msg = JSON.parse(ev.data);
          if (msg.type === 'hello') {
            serverSupportsTouch = msg.features?.touch === true;
            serverSupportsTwoFingers = msg.features?.twoFingers === true;
            serverSupportsHinge = msg.features?.hinge === true;
            serverSupportsViewScale = msg.features?.viewScale === true;
            reportViewScaleAfresh();  // a new connection: the server has not heard it yet
          } else if (msg.type === 'logs' && Array.isArray(msg.entries) && msg.udid) {
            appendLogs(String(msg.udid), msg.entries);
          } else if (msg.type === 'log' && msg.entry && msg.udid) {
            appendLogs(String(msg.udid), [msg.entry]);
          } else if (msg.type === 'ack' && !msg.ok && msg.error) {
            showToast(msg.error);
          } else if ((msg.type === 'stream_error' || msg.type === 'notice') && msg.message) {
            showToast(msg.message);
          } else if (msg.type === 'state' && msg.state) {
            applyServerState({ ...msg.state, wsUrl: wsUrlPrivate, httpUrl: null, port: 0 });
          } else if (msg.type === 'orientation' && msg.udid === snapshot?.activeUdid) {
            applyOrientationReport(msg.device, msg.screen, msg.fold);
          } else if (msg.type === 'hinge' && msg.udid === snapshot?.activeUdid && typeof msg.degrees === 'number') {
            if (!paneFolding()) followHinge(msg.degrees);  // the pane's own fold draws itself
          } else if (msg.type === 'video_config' && msg.udid && msg.codec && msg.description) {
            configureVideo(wsGen, msg);
          }
        } catch {}
        return;
      }
      const view = new Uint8Array(ev.data);
      if (view.length < 3) return;
      if (view[0] === 4) {
        // H.264: [4][udidLen][udid][flags][8-byte BE timestamp µs][AVCC access unit]; flags: bit 0 a keyframe, bits 1
        // and 2 the foldable screen the stream captures (cover, inner).
        const at = 2 + view[1];
        if (view.length <= at + 9) return;
        const frameUdid = textDecoder.decode(view.subarray(2, at));
        const timestamp = Number(new DataView(view.buffer, view.byteOffset + at + 1, 8).getBigUint64(0));
        const flags = view[at];
        const screen: FoldScreen | undefined = flags & 2 ? 'cover' : flags & 4 ? 'inner' : undefined;
        decodeVideoChunk(wsGen, frameUdid, screen, (flags & 1) === 1, timestamp, view.subarray(at + 9));
        return;
      }
      if (isScreenFrozen()) return;
      const mime = view[0] === 2 ? 'image/png' : view[0] === 3 ? 'image/bmp' : 'image/jpeg';
      const udidLen = view[1];
      if (view.length <= 2 + udidLen) return;
      const frameUdid = textDecoder.decode(view.subarray(2, 2 + udidLen));
      void drawImageFrame(wsGen, frameUdid, new Blob([view.subarray(2 + udidLen)], { type: mime }));
    };

    const handleSocketDrop = () => {
      if (ws !== sock) return;
      ws = null;
      transportGen++;
      forgetShownFrame();
      closeVideoDecoders();
      resetLivePointer();
      try { sock.close(); } catch {}
      if (!wsIntentionalClose && !document.hidden) {
        startFallbackPoll();
        scheduleReconnect();
      }
    };

    sock.onerror = handleSocketDrop;
    sock.onclose = handleSocketDrop;
  } catch {
    startFallbackPoll();
  }
}

// --- Manual input dispatch (gated on displayedFrameUdid === activeUdid across WS and MCP fallback) ---
export async function sendManualInput(payload: Record<string, unknown>, explicitUdid?: string) {
  const activeUdid = snapshot?.activeUdid ?? null;
  const targetUdid = explicitUdid ?? displayedFrameUdid;
  if (!activeUdid || !targetUdid || targetUdid !== activeUdid || displayedFrameUdid !== activeUdid) {
    showToast('Waiting for simulator screen…');
    return;
  }

  const tagged = { ...payload, expectedUdid: targetUdid };
  if (ws && ws.readyState === WebSocket.OPEN) {
    cmdSeq++;
    ws.send(JSON.stringify({ ...tagged, seq: cmdSeq, clientTs: performance.now() }));
    return;
  }
  try {
    await app.callServerTool({ name: 'app_interact', arguments: tagged });
  } catch (err: any) {
    showToast(String(err?.message || err));
  }
}

/** The connected server announced live touch in its hello; older servers only understand tap/swipe. */
export let serverSupportsTouch = false;

export let serverSupportsTwoFingers = false;

/** The server takes a dragged hinge slider's moves over the WebSocket. */
export let serverSupportsHinge = false;

/** The server encodes the video at the size the pane says it draws (see reportViewScale). */
export let serverSupportsViewScale = false;

/** Pauses the stream while the pane is hidden and resumes it when shown. The pane's entry calls this once at start. */
export function installTransportPause() {
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      stopTransport();
    } else {
      startTransport();
      if ($('log-drawer').classList.contains('open')) {
        void loadInitialLogs();
      }
    }
  });
}
