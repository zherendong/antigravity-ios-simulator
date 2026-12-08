import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import type { AxNode, DeviceFrame, DeviceInfo, FoldPosition, FoldScreen, FoldState, LogEntry, PrivateAppSnapshot, PublicAppSnapshot } from '../shared/types.js';
import { DuoModel, rightTurnFor } from './duo-model.js';
import { foldPositionAt } from '../shared/types.js';
import { clockwiseDegrees, isLandscape, isUIKitOrientation, turnDevice, type UIKitOrientation } from '../shared/orientation.js';
import { formatAxNodeLine, formatAxTree, hitTestAxNode } from '../shared/ax-format.js';
import {
  classifyGesture,
  clientToRotatedBoxPoint,
  getEffectiveScreenDimensions,
  type LogicalPoint,
} from './input-mapper.js';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

declare const __BUILD_ID__: string;
/** The build this pane came from (set by scripts/build.mjs); compared with the server's to spot an update. */
const PANE_BUILD_ID = typeof __BUILD_ID__ === 'string' ? __BUILD_ID__ : 'dev';
let updateBannerDismissed = false;
/** After the WebSocket drops (for example the launcher swapped in an updated server), try to reconnect. */
let reconnectTimer: number | null = null;
let reconnectDelayMs = 1000;

const screenCanvas = $<HTMLCanvasElement>('screen');
// Display P3, so a wide-colour screen's picture keeps its colours (the video says which colours it carries).
const screenCtx = screenCanvas.getContext('2d', { colorSpace: 'display-p3' })!;
const overlayCanvas = $<HTMLCanvasElement>('overlay');
const overlayCtx = overlayCanvas.getContext('2d')!;
const textDecoder = new TextDecoder();

const app = new App({ name: 'iOS Simulator', version: '0.1.0' }, {});

let snapshot: PrivateAppSnapshot | null = null;
let ws: WebSocket | null = null;
let wsUrlPrivate: string | null = null;
let wsIntentionalClose = false;
let wsFramesInSec = 0;
let transportGen = 0;
let rendering = false;
let latestFrame: { gen: number; udid: string; blob: Blob } | null = null;
let displayedFrameUdid: string | null = null;
let displayedFrameSize: { width: number; height: number } | null = null;
let currentScreenBox = { width: 280, height: 606 };
/** A portrait screen box is this tall in CSS pixels (before zoom); a landscape one this wide less 66. */
const SCREEN_BOX_HEIGHT = 606;
let fallbackTimer: number | null = null;
let pollEnvTimer: number | null = null;
let zoomFactor: number | 'fit' = 'fit';
let showBezel = true;
let prefsHydrated = false;
let uiMode: 'live' | 'inspect' | 'annotate' = 'live';
let inspectedTree: AxNode | null = null;
let inspectedTreeUdid: string | null = null;
let hoveredAxNode: AxNode | null = null;
let selectedAxNode: AxNode | null = null;
let selectedAxCompact: string | null = null;
let inspectRequestSeq = 0;
let lastRemeasureKey: string | null = null;
/**
 * A frame at full size: shown at display resolution, and used for screenshots and annotations. Video frames come in
 * the panel's portrait layout; image frames (screenshots) come upright for the app and carry `turn`, the clockwise
 * degrees that put them in the panel's layout.
 */
interface ScreenFrame { source: VideoFrame | ImageBitmap; sourceWidth: number; sourceHeight: number; turn: number }
/** Which screen a frame shows: a foldable's video names its screen; image frames and a one-screen device's video do not. */
type FrameKey = FoldScreen | 'main';
/** The newest frame of each screen. */
const screenFrames = new Map<FrameKey, ScreenFrame>();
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
let deviceAngle = 0;
let deviceAngleFor: UIKitOrientation = 1;
/** The zoom scale applied to the device last (fit or fixed). */
let currentScale = 1;
let prevActiveState: string | null = null;
// H.264 live video (WebCodecs). Image frames remain for the MCP polling fallback and hosts without WebCodecs.
let h264Supported = false;
/**
 * An H.264 stream and its decoder: the device's screen, or one of a foldable's two (the server streams both, so a
 * screen lighting up during a fold shows at once).
 */
interface VideoChannel { gen: number; udid: string; screen?: FoldScreen; config: VideoDecoderConfig; decoder: VideoDecoder | null; needsKey: boolean }
const videoChannels = new Map<FrameKey, VideoChannel>();
let videoErrorTimes: number[] = [];
const INSPECT_IDLE_LABEL = 'Inspect (paused) — hover & click';
/** Recent log lines of the active simulator: all of them, and those from installed apps kept apart. */
let logs: LogEntry[] = [];
let appLogs: LogEntry[] = [];
/** The drawer shows iOS system processes too, not only apps installed on the simulator. */
let showSystemLogs = false;
const APP_LOG_LIMIT = 500;
const ALL_LOG_LIMIT = 1000;
let logsUdid: string | null = null;
let logsRequestSeq = 0;
let axeBannerDismissed = false;
let toastTimer: number | null = null;
let cmdSeq = 0;

function showToast(msg: string) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el.classList.remove('show'), 2400);
}

function escapeHtml(s: string): string {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** The orientation of the app on screen: from the helper, else the server's portrait/landscape. */
function screenOrientation(): UIKitOrientation {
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
function updateDeviceRotation() {
  const target = deviceOrientationNow();
  if (target === deviceAngleFor) return;
  let delta = (((clockwiseDegrees(target) - clockwiseDegrees(deviceAngleFor)) % 360) + 540) % 360 - 180;
  if (delta === -180 && lastTurn === 'right') delta = 180;
  deviceAngle += delta;
  deviceAngleFor = target;
  applyZoom();
}

function rotateDevice(direction: 'left' | 'right') {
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
function applyOrientationReport(device: unknown, screen: unknown, fold: unknown) {
  const prevScreen = screenOrientation();
  reportedDevice = isUIKitOrientation(device) ? device : null;
  reportedScreen = isUIKitOrientation(screen) ? screen : null;
  reportedFoldScreen = fold === 'cover' || fold === 'inner' ? fold : null;
  if (requestedDevice && reportedDevice === requestedDevice.orientation) requestedDevice = null;
  if (screenOrientation() !== prevScreen) onScreenOrientationChanged();
  updateDeviceRotation();
}

/** Inspect boxes and annotations belong to one screen layout; start over when the app turns. */
function onScreenOrientationChanged() {
  if (uiMode === 'inspect') {
    resetInspectState();
    void loadInspectTree();
  } else if (uiMode === 'annotate') {
    annotateStrokes = [];
    clearOverlay();
  }
  layoutOverlay();
}

// --- Frame decoding (generation-guarded so closed transports cannot restore stale frames) ---
async function drawImageFrame(gen: number, udid: string, blob: Blob) {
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
function keepFrame(key: FrameKey, frame: ScreenFrame) {
  const previous = screenFrames.get(key);
  if (previous && previous.source !== frame.source) previous.source.close();
  screenFrames.set(key, frame);
}

/**
 * The frame of the screen drawn now: a foldable's own video frame of that screen, else an image frame (which does
 * not name its screen) once the pane is not switching screens ahead of the server.
 */
function shownFrame(): ScreenFrame | null {
  const own = activeFold() ? screenFrames.get(shownScreen) : undefined;
  if (own) return own;
  const main = screenFrames.get('main');
  return main && !(activeFold() && pendingScreen) ? main : null;
}

/** The shown frame's size in the panel's portrait layout. */
function shownFramePanelSize(): { width: number; height: number } | null {
  const frame = shownFrame();
  if (!frame) return null;
  const quarter = frame.turn % 180 !== 0;
  return quarter ? { width: frame.sourceHeight, height: frame.sourceWidth } : { width: frame.sourceWidth, height: frame.sourceHeight };
}

/** Draws `source` turned clockwise by `turn` degrees (a multiple of 90) so it fills a w x h canvas. */
function drawTurned(ctx: CanvasRenderingContext2D, source: CanvasImageSource, turn: number, w: number, h: number) {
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
function clearFrames() {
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
function drawLastFrame() {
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
function forgetShownFrame(keepSize = false) {
  latestFrame = null;
  displayedFrameUdid = null;
  if (!keepSize) displayedFrameSize = null;
}

function setDisplayedFrameUdid(udid: string | null) {
  displayedFrameUdid = udid;
}

function setDisplayedFrameSize(size: { width: number; height: number } | null) {
  displayedFrameSize = size;
}

/** Shared bookkeeping after any frame (image or video) is painted to the screen canvas. */
function notePaintedFrame(udid: string, width: number, height: number) {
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

// --- H.264 video (WebCodecs) ---
/** Whether this pane can decode H.264, found out once as it starts. */
async function initVideoSupport() {
  h264Supported = await detectH264();
}

async function detectH264(): Promise<boolean> {
  try {
    if (typeof VideoDecoder === 'undefined') return false;
    // High profile level 5.2: what the helper produces for a full-size phone screen at up to 120 fps.
    const res = await VideoDecoder.isConfigSupported({ codec: 'avc1.640034', optimizeForLatency: true });
    return Boolean(res.supported);
  } catch {
    return false;
  }
}

function base64ToBytes(b64: string): Uint8Array {
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

function closeVideoDecoders() {
  for (const channel of videoChannels.values()) {
    try { channel.decoder?.close(); } catch {}
  }
  videoChannels.clear();
}

/** Ask the server for a keyframe of one stream (a foldable screen's), or of all, e.g. after a decoder lost sync. */
function requestKeyframe(screen?: FoldScreen) {
  if (videoChannels.size > 0 && ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: 'request_keyframe', ...(screen ? { screen } : {}) }));
  }
}

function configureVideo(gen: number, msg: any) {
  const screen: FoldScreen | undefined = msg.screen === 'cover' || msg.screen === 'inner' ? msg.screen : undefined;
  const key: FrameKey = screen ?? 'main';
  try { videoChannels.get(key)?.decoder?.close(); } catch {}
  const channel: VideoChannel = {
    gen,
    udid: String(msg.udid),
    screen,
    config: {
      codec: String(msg.codec),
      description: base64ToBytes(String(msg.description)),
      codedWidth: Number(msg.width),
      codedHeight: Number(msg.height),
      optimizeForLatency: true,
      hardwareAcceleration: 'prefer-hardware',
    },
    decoder: null,
    needsKey: true,
  };
  videoChannels.set(key, channel);
  createVideoDecoder(channel);
}

function createVideoDecoder(channel: VideoChannel) {
  const decoder = new VideoDecoder({
    output: (frame) => paintVideoFrame(channel, frame),
    error: () => {
      if (channel.decoder !== decoder) return;
      channel.decoder = null;
      const now = Date.now();
      videoErrorTimes = [...videoErrorTimes.filter((t) => now - t < 10_000), now];
      if (videoErrorTimes.length >= 3) {
        // Keeps failing: reconnect without H.264 so the server sends image frames instead.
        h264Supported = false;
        showToast('Video decoding failed; switching to image frames');
        startTransport();
        return;
      }
      createVideoDecoder(channel);
      requestKeyframe(channel.screen);
    },
  });
  decoder.configure(channel.config);
  channel.decoder = decoder;
  channel.needsKey = true;
}

function decodeVideoChunk(gen: number, udid: string, screen: FoldScreen | undefined, key: boolean, timestamp: number, data: Uint8Array) {
  const channel = videoChannels.get(screen ?? 'main');
  const decoder = channel?.decoder;
  if (!channel || !decoder || channel.gen !== gen || channel.udid !== udid) return;
  if (channel.needsKey && !key) return;
  if (!key && decoder.decodeQueueSize > 6) {
    // Decoder is behind: skip to the next keyframe rather than show ever-older frames.
    channel.needsKey = true;
    requestKeyframe(channel.screen);
    return;
  }
  channel.needsKey = false;
  decoder.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp, data }));
}

function paintVideoFrame(channel: VideoChannel, frame: VideoFrame) {
  let kept = false;
  try {
    // While Inspect/Annotate freeze the picture, keep decoding (so the decoder stays in sync) but do not paint.
    if (channel.gen !== transportGen || (snapshot?.activeUdid && channel.udid !== snapshot.activeUdid) || isScreenFrozen()) return;
    const width = frame.displayWidth;
    const height = frame.displayHeight;
    keepFrame(channel.screen ?? 'main', { source: frame, sourceWidth: width, sourceHeight: height, turn: 0 });
    kept = true;
    if (shownFrame()?.source !== frame) {
      // The other screen of a foldable: its face of the model shows it (a screen lighting up during a fold).
      if (channel.screen) paintModelFace(channel.screen);
      return;
    }
    notePaintedFrame(channel.udid, width, height);  // may resize the screen box first
    drawLastFrame();
  } finally {
    if (!kept) frame.close();
  }
}

/** The next command number for messages over the WebSocket. */
function nextCmdSeq(): number {
  return ++cmdSeq;
}

function setWsUrl(url: string) {
  wsUrlPrivate = url;
}

/** Frames and answers on their way belong to an older transport from now on (the device changed). */
function bumpTransportGen() {
  transportGen++;
}

function stopTransport() {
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

function startTransport() {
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
    // A pane that decodes H.264 draws both of a foldable's screens from their own streams; log lines come in batches.
    const sock = new WebSocket(`${url}${h264Supported ? '&video=h264&screens=both' : ''}&logs=batched`);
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
          } else if (msg.type === 'state_changed') {
            void refreshState(false);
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

window.setInterval(() => {
  if ((ws && ws.readyState === WebSocket.OPEN) || fallbackTimer !== null) {
    $('fps-badge').textContent = `${wsFramesInSec} fps${videoChannels.size > 0 ? ' · H.264' : ''}`;
  }
  wsFramesInSec = 0;
}, 1000);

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

// --- Manual input dispatch (gated on displayedFrameUdid === activeUdid across WS and MCP fallback) ---
async function sendManualInput(payload: Record<string, unknown>, explicitUdid?: string) {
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

// --- Setup Wizard (6-state auto-polling) ---
function renderSetupWizard(snap: PublicAppSnapshot) {
  const env = snap.env;
  const container = $('setup-screen');
  const xcodeDone = env.xcodeInstalled;
  const selectDone =
    env.state === 'xcode_license_pending' || env.state === 'runtime_missing' || env.state === 'ready';
  const licenseDone = env.state === 'runtime_missing' || env.state === 'ready';
  const runtimeDone = env.state === 'ready';

  let primaryBtnHtml = `<button id="setup-primary" class="primary-btn">Open Mac App Store</button>`;
  if (
    env.state === 'xcode_not_selected' ||
    env.state === 'xcode_license_pending' ||
    env.state === 'runtime_missing'
  ) {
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
            ${env.commands.selectXcode ? `<div class="cmd-chip" id="cmd-select-xcode">📋 ${escapeHtml(env.commands.selectXcode)}</div>` : ''}
          </div>
        </div>
        <div class="step-item ${!selectDone ? 'muted' : ''}">
          <span class="step-dot ${licenseDone ? 'done' : ''}">${licenseDone ? '✓' : ''}</span>
          <div>
            <div class="step-title">Accept Xcode License</div>
            <div class="step-desc">${licenseDone ? 'Xcode license accepted.' : 'Requires admin (sudo) once after installing Xcode.'}</div>
            ${env.commands.acceptLicense ? `<div class="cmd-chip" id="cmd-accept-license">📋 ${escapeHtml(env.commands.acceptLicense)}</div>` : ''}
          </div>
        </div>
        <div class="step-item ${!licenseDone ? 'muted' : ''}">
          <span class="step-dot ${runtimeDone ? 'done' : ''}">${runtimeDone ? '✓' : ''}</span>
          <div>
            <div class="step-title">Install iOS Simulator Runtime</div>
            <div class="step-desc">${runtimeDone ? `${env.iosRuntimesCount} runtime(s) ready.` : 'Download an iOS runtime via Xcode or CLI.'}</div>
            ${env.commands.downloadRuntime ? `<div class="cmd-chip" id="cmd-download-runtime">📋 ${escapeHtml(env.commands.downloadRuntime)}</div>` : ''}
          </div>
        </div>
        <div class="step-item">
          <span class="step-dot ${env.axeInstalled ? 'done' : ''}">${env.axeInstalled ? '✓' : ''}</span>
          <div>
            <div class="step-title">Optional: AXe Interactive Driver</div>
            <div class="step-desc">${env.axeInstalled ? 'AXe detected (direct touch & UI tree enabled).' : 'Unlocks 30fps live touch & DevTools element picker.'}</div>
            ${env.commands.installAxe ? `<div class="cmd-chip" id="cmd-install-axe">📋 ${escapeHtml(env.commands.installAxe)}</div>` : ''}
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

  const bindCopyChip = (id: string, cmd?: string) => {
    const el = document.getElementById(id);
    if (!el || !cmd) return;
    el.dataset.copy = cmd;
    el.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(cmd);
        showToast('Command copied to clipboard');
      } catch {
        showToast(cmd);
      }
    });
  };
  bindCopyChip('cmd-select-xcode', env.commands.selectXcode);
  bindCopyChip('cmd-accept-license', env.commands.acceptLicense);
  bindCopyChip('cmd-download-runtime', env.commands.downloadRuntime);
  bindCopyChip('cmd-install-axe', env.commands.installAxe);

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

// --- Render full UI from PrivateAppSnapshot ---
function setSnapshot(next: PrivateAppSnapshot) {
  snapshot = next;
}

function applySnapshot(next: PrivateAppSnapshot) {
  const prevUdid = snapshot?.activeUdid ?? null;
  const deviceChanged = prevUdid !== next.activeUdid;
  const gotNewWsUrl = Boolean(next.wsUrl && next.wsUrl !== wsUrlPrivate);

  setSnapshot(next);
  if (next.wsUrl) setWsUrl(next.wsUrl);

  if (deviceChanged) {
    bumpTransportGen();
    forgetShownFrame();
    forgetOrientationReports();
    clearFrames();
    resetLivePointer();
    // Inspect and Annotate work on one device's frozen screen; leave them when the device changes.
    if (uiMode !== 'live') setUiMode('live');
    resetLogs();
  }

  if (!prefsHydrated) {
    prefsHydrated = true;
    if (next.prefs.zoom !== undefined) setZoomFactor(next.prefs.zoom);
    if (next.prefs.showBezel !== undefined) setShowBezel(next.prefs.showBezel);
    setShowSystemLogs(next.prefs.showSystemLogs ?? showSystemLogs);
  }

  const badge = $('cap-badge');
  badge.className = `badge ${next.capabilities.kind}`;
  badge.textContent = next.capabilities.label;
  badge.title = !next.capabilities.accessibilityTree
    ? 'Click for the AXe install command (needed for the element inspector)'
    : next.capabilities.kind === 'native'
      ? 'Input and the element inspector run through the plugin\'s own helpers'
      : next.capabilities.label;
  $('btn-exit-demo').style.display = next.demoMode ? 'inline-flex' : 'none';
  $('menu-demo-btn').textContent = next.demoMode ? 'Exit Demo Mode' : 'Switch to Demo Mode';

  const paneIsStale = PANE_BUILD_ID !== 'dev' && Boolean(next.buildId) && next.buildId !== 'dev' && next.buildId !== PANE_BUILD_ID;
  $('update-banner').classList.toggle('visible', paneIsStale && !updateBannerDismissed);
  const showAxeBanner = !next.demoMode && next.env.state === 'ready' && !next.capabilities.accessibilityTree && !axeBannerDismissed;
  $('axe-banner').classList.toggle('visible', showAxeBanner);
  if (next.env.commands.installAxe) {
    $('axe-banner-copy').textContent = `📋 ${next.env.commands.installAxe}`;
    $('axe-banner-copy').dataset.copy = next.env.commands.installAxe;
  }

  renderDeviceMenu(next);

  const dev = next.activeDevice;
  // Same device, new state (e.g. shut down from another tool): drop the stale picture and reconnect so the
  // stream stops or starts with the device.
  const activeStateChanged = !deviceChanged && prevActiveState !== null && dev?.state !== prevActiveState;
  prevActiveState = dev?.state ?? null;
  if (activeStateChanged) {
    if (dev?.state !== 'Booted') {
      clearFrames();
      setDisplayedFrameUdid(null);
    }
    startTransport();
  }
  // Boot is offered only for a simulator that is shut down; one that is booting says so instead.
  const bootBtn = $<HTMLButtonElement>('btn-boot');
  const booting = dev?.state === 'Booting';
  bootBtn.style.display = dev && dev.state !== 'Booted' ? 'inline-flex' : 'none';
  bootBtn.disabled = booting;
  bootBtn.textContent = booting ? 'Booting…' : 'Boot';

  const bezel = $('bezel');
  bezel.classList.toggle('frameless', !showBezel);
  updateBezelTouchable();

  const needsSetup = !next.demoMode && next.env.state !== 'ready';
  const setupEl = $('setup-screen');
  if (needsSetup) {
    if (uiMode !== 'live') setUiMode('live');
    setupEl.style.display = 'flex';
    renderSetupWizard(next);
    stopTransport();
    ensureEnvPolling();
  } else {
    setupEl.style.display = 'none';
    stopEnvPolling();
    // Also upgrade from polling to WebSocket once the private wsUrl arrives
    if (deviceChanged || (!ws && !fallbackTimer) || (gotNewWsUrl && !ws)) {
      startTransport();
    }
    if (deviceChanged || logsUdid !== next.activeUdid) {
      void loadInitialLogs();
    }
    if (uiMode !== 'live' && !next.demoMode && dev?.state !== 'Booted') {
      setUiMode('live');
    }
  }
  if (deviceChanged) {
    forgetInnerFrame();
    forgetPendingScreen();
  }
  syncFold();
  updateScreenBoxSize();
  applyZoom();
  updateDeviceRotation();  // the server's portrait/landscape counts when the helper has not reported
}

// --- Device frames: each model's frame drawn from Xcode's device artwork (app_device_frame), with its screen's shape;
// the CSS frame stands in until it arrives, and when Xcode has no artwork for the model. ---
const deviceFrames = new Map<string, Promise<DeviceFrame | null>>();
let deviceFrame: DeviceFrame | null = null;
/** A foldable's inner screen has its own frame artwork. */
let innerFrame: DeviceFrame | null = null;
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

function layoutDeviceFrame() {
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

// --- Foldables: a hinge with a cover screen outside and an inner screen across both halves. The pane draws the
// screen the server reports in use; while its own fold request is under way it shows the screen to expect at once.
// While it folds, half open, or turns from one screen to the other, the device is drawn as a solid model (see
// duo-model.ts): the half with the screen in use faces the viewer, and a change of screen turns the device over like
// a book. Fully open or closed it is the flat frame, at the same scale. ---
const duoHost = document.createElement('div');
duoHost.className = 'duo-host';
$('bezel').appendChild(duoHost);
const duoModel = new DuoModel(duoHost);
/** The device type the model is built for, and whether its artwork is in. */
let duoModelKey: string | null = null;
let duoModelReady = false;
let shownScreen: FoldScreen = 'cover';
/** The screen the pane switched to ahead of the server, until the server reports it (or gives up on it). */
let pendingScreen: { screen: FoldScreen; until: number } | null = null;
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
function paneFolding(): boolean {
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

const FOLD_BUTTONS = [
  ['pill-fold-closed', 'closed'],
  ['pill-fold-half', 'half_open'],
  ['pill-fold-open', 'open'],
] as const;

function activeFold(): FoldState | undefined {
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
function foldScale(): number {
  return innerFrame ? SCREEN_BOX_HEIGHT / innerFrame.screenHeight : 1;
}

/** How the frame is turned for the screen drawn: the inner screen's panel a quarter clockwise, the cover not. */
function naturalAngle(): number {
  return shownScreen === 'inner' ? clockwiseDegrees(4) : 0;
}

/** Builds the model once both screens' artwork is in (each foldable model has its own). */
function ensureDuoModel() {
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
const paintedFaces = new Map<FoldScreen, { source: CanvasImageSource; pixels: number }>();

/** Draws each screen's newest picture onto its face of the model (see paintModelFace). */
function paintModelScreen() {
  paintModelFace('inner');
  paintModelFace('cover');
}

/**
 * Draws a screen's newest picture onto its face of the model: its own video frame, in the panel's layout already, so
 * the picture is scaled once; for the screen drawn now without one, the screen canvas (image frames, or blank while
 * it waits for its first picture). Any other screen is dark. A dark screen's video is black, so each face shows what
 * its screen shows, both of them while a fold lights both.
 */
function paintModelFace(screen: FoldScreen) {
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
function syncFold() {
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
function followHinge(degrees: number) {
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
function fadeInNewScreen() {
  if (!screenFading) return;
  screenFading = false;
  screenCanvas.style.transition = 'opacity 0.22s ease-out';
  screenCanvas.style.opacity = '1';
  duoModel.showScreen(shownScreen, true);
}

/** The device changed: no screen switch is pending any more. */
function forgetPendingScreen() {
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
function updateModel() {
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
function foldDevice(position: FoldPosition) {
  if (!activeFold()) return;
  const degrees = position === 'closed' ? 0 : position === 'open' ? 180 : HALF_OPEN_DEGREES;
  if (Math.abs(targetHinge() - degrees) < 1) return;  // there already, or on the way
  void foldTo(degrees);
}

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

/**
 * Where a pointer on the model lands on the flat frame's screen, in client pixels: undo the bezel's zoom and turn and
 * the model's own turn, find the point on the screen in use (see DuoModel.screenPointAt), and place it on the flat
 * screen box as the flat frame draws it. A point off the screen goes to its nearest edge, like a press on the frame.
 */
function flatClientPoint(clientX: number, clientY: number): { x: number; y: number } {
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

function updateScreenBoxSize() {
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
function layoutOverlay() {
  const screen = screenOrientation();
  const quarter = isLandscape(screen);
  overlayCanvas.style.width = `${quarter ? currentScreenBox.height : currentScreenBox.width}px`;
  overlayCanvas.style.height = `${quarter ? currentScreenBox.width : currentScreenBox.height}px`;
  overlayCanvas.style.transform = `translate(-50%, -50%) rotate(${-clockwiseDegrees(screen)}deg)`;
}

/** The device changed: the helper's and the pane's own orientation reports no longer apply. */
function forgetOrientationReports() {
  reportedDevice = null;
  reportedScreen = null;
  reportedFoldScreen = null;
  requestedDevice = null;
  lastRequestedDevice = null;
}

function setShowBezel(show: boolean) {
  showBezel = show;
}

function setZoomFactor(next: number | 'fit') {
  zoomFactor = next;
}

function forgetInnerFrame() {
  innerFrame = null;
}

function setZoom(next: number | 'fit') {
  zoomFactor = next;
  applyZoom();
  void app.callServerTool({
    name: 'app_control',
    arguments: { action: 'save_prefs', payload: { zoom: zoomFactor } },
  });
}

function applyZoom() {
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
function reportViewScaleAfresh() {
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

/**
 * Snapshots apply in the order they were asked for: each request for one takes a ticket as it is sent, and an answer
 * older than the snapshot last applied is dropped (a slow refresh must not undo a newer state, such as a device just
 * picked).
 */
let snapshotTickets = 0;
let appliedTicket = 0;
function takeSnapshotTicket(): number {
  return ++snapshotTickets;
}
function applySnapshotFrom(ticket: number, next: PrivateAppSnapshot) {
  if (ticket < appliedTicket) return;
  appliedTicket = ticket;
  applySnapshot(next);
}

/** The refresh being made, and one more asked for meanwhile (it runs once this one ends, with everything asked for). */
let refreshRunning: Promise<void> | null = null;
let refreshQueued: { refreshEnv: boolean; remeasureScreen: boolean; done: Promise<void> } | null = null;

/** Reads the server's state: one read at a time, asks made meanwhile merged into a single read after it. */
function refreshState(refreshEnv: boolean, remeasureScreen = false): Promise<void> {
  if (!refreshRunning) return startRefresh(refreshEnv, remeasureScreen);
  if (refreshQueued) {
    refreshQueued.refreshEnv ||= refreshEnv;
    refreshQueued.remeasureScreen ||= remeasureScreen;
    return refreshQueued.done;
  }
  const queued = { refreshEnv, remeasureScreen, done: Promise.resolve() };
  queued.done = refreshRunning
    .catch(() => {})
    .then(() => {
      refreshQueued = null;
      return startRefresh(queued.refreshEnv, queued.remeasureScreen);
    });
  refreshQueued = queued;
  return queued.done;
}

function startRefresh(refreshEnv: boolean, remeasureScreen: boolean): Promise<void> {
  const ticket = takeSnapshotTicket();
  const run = (async () => {
    const res: any = await app.callServerTool({ name: 'app_state', arguments: { refreshEnv, remeasureScreen } });
    if (res?.structuredContent) applySnapshotFrom(ticket, res.structuredContent as PrivateAppSnapshot);
  })();
  refreshRunning = run;
  return run.finally(() => {
    if (refreshRunning === run) refreshRunning = null;
  });
}

async function toggleDemoMode(enabled: boolean) {
  const ticket = takeSnapshotTicket();
  const res: any = await app.callServerTool({ name: 'app_toggle_demo', arguments: { enabled } });
  if (res?.structuredContent) {
    applySnapshotFrom(ticket, res.structuredContent as PrivateAppSnapshot);
    showToast(enabled ? 'Demo Mode enabled' : 'Returned to live macOS environment');
  }
}

// --- Live Canvas Pointer Gestures (locked to pointerdown UDID; cancelled on device switch) ---
let activePointerId: number | null = null;
let pointerDownPt: LogicalPoint | null = null;
let pointerDownUdid: string | null = null;
let pointerDownTs = 0;
/** The connected server announced live touch in its hello; older servers only understand tap/swipe. */
let serverSupportsTouch = false;
let serverSupportsTwoFingers = false;
/** The server takes a dragged hinge slider's moves over the WebSocket. */
let serverSupportsHinge = false;
/** The server encodes the video at the size the pane says it draws (see reportViewScale). */
let serverSupportsViewScale = false;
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
installTouchCursors();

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

function sendHingeMove(degrees: number): boolean {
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

function resetLivePointer() {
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
function clientToScreenPoint(clientX: number, clientY: number): LogicalPoint {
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
function isScreenFrozen(): boolean {
  return uiMode === 'annotate' || (uiMode === 'inspect' && inspectedTree !== null);
}

/**
 * The one logical screen size used for live taps, the inspect overlay and annotations. The server
 * fills `screenPoints` from the element tree's root when it can read the tree, so it matches tap space.
 */
function getOverlayDimensions(): { width: number; height: number } {
  const dev = snapshot?.activeDevice;
  return dev
    ? getEffectiveScreenDimensions(dev.screenPoints, isLandscape(screenOrientation()) ? 'landscape' : 'portrait')
    : { width: 393, height: 852 };
}

/**
 * Foldables (and models missing from the server's fallback table) can show a frame whose aspect
 * ratio disagrees with `screenPoints`; ask the server to re-measure once per device and frame size.
 */
function checkScreenGeometry() {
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
function updateBezelTouchable() {
  const ready = Boolean(snapshot && (snapshot.demoMode || (snapshot.env.state === 'ready' && snapshot.activeDevice?.state === 'Booted')));
  $('bezel').classList.toggle('touchable', uiMode === 'live' && ready && showBezel);
}

function setUiMode(next: 'live' | 'inspect' | 'annotate') {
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

function stopAnnotateDraw() {
  annotateDrawing = false;
}
overlayCanvas.addEventListener('pointerup', stopAnnotateDraw);
overlayCanvas.addEventListener('pointercancel', stopAnnotateDraw);
overlayCanvas.addEventListener('lostpointercapture', stopAnnotateDraw);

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

async function attachScreenshotOrAnnotation(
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

// --- Logs Drawer (strictly attributed to activeUdid) ---
function getFilteredLogs(): LogEntry[] {
  const filter = ($<HTMLInputElement>('log-filter').value || '').toLowerCase();
  const base = showSystemLogs ? logs : appLogs;
  const filtered = filter
    ? base.filter((l) => l.process.toLowerCase().includes(filter) || l.message.toLowerCase().includes(filter))
    : base;
  return filtered.slice(-200);
}

/** The device changed: its logs are dropped, and an answer on its way for the old one is ignored. */
function resetLogs() {
  setLogs([]);
  logsUdid = null;
  logsRequestSeq++;
  renderLogs();
}

function setShowSystemLogs(show: boolean) {
  showSystemLogs = show;
  $<HTMLInputElement>('log-show-system').checked = show;
}

function setLogs(entries: LogEntry[]) {
  logs = entries.slice(-ALL_LOG_LIMIT);
  appLogs = entries.filter((e) => e.source === 'app').slice(-APP_LOG_LIMIT);
}

/** New log lines of a simulator: kept, and drawn once for the batch while the drawer is open. */
function appendLogs(udid: string, entries: LogEntry[]) {
  if (!snapshot?.activeUdid || udid !== snapshot.activeUdid || entries.length === 0) return;
  if (logsUdid !== udid) {
    setLogs([]);
    logsUdid = udid;
  }
  let shown = showSystemLogs;
  for (const entry of entries) {
    logs.push(entry);
    if (entry.source === 'app') {
      appLogs.push(entry);
      shown = true;
    }
  }
  if (logs.length > ALL_LOG_LIMIT) logs.splice(0, logs.length - ALL_LOG_LIMIT);
  if (appLogs.length > APP_LOG_LIMIT) appLogs.splice(0, appLogs.length - APP_LOG_LIMIT);
  if (shown && $('log-drawer').classList.contains('open')) renderLogs();
}

function renderLogs() {
  const body = $('log-body');
  const lines = getFilteredLogs();
  if (lines.length === 0) {
    const filtered = Boolean(($<HTMLInputElement>('log-filter').value || '').trim());
    const hint = filtered
      ? 'No log lines match the filter.'
      : showSystemLogs
        ? 'No log lines yet.'
        : 'No logs yet from apps installed on this simulator. Turn on “All processes” to see iOS system logs, which are mostly harmless errors from services the simulator does not have.';
    body.innerHTML = `<div class="log-empty">${escapeHtml(hint)}</div>`;
    return;
  }
  body.innerHTML = lines
    .map((l) => `<div class="log-line ${l.level}">${escapeHtml(`${l.ts} [${l.process}] ${l.message}`)}</div>`)
    .join('');
  body.scrollTop = body.scrollHeight;
}

async function loadInitialLogs() {
  const expectedUdid = snapshot?.activeUdid;
  if (!expectedUdid) {
    setLogs([]);
    logsUdid = null;
    renderLogs();
    return;
  }
  const reqSeq = ++logsRequestSeq;
  try {
    // What the server's live log holds: system processes' lines only while "All processes" is on (the server follows
    // them only then), and no fresh read of the whole log while the stream is young.
    const res: any = await app.callServerTool({
      name: 'app_logs',
      arguments: { limit: ALL_LOG_LIMIT, includeSystem: showSystemLogs, preferLive: true },
    });
    const sc = res?.structuredContent;
    if (reqSeq !== logsRequestSeq || snapshot?.activeUdid !== expectedUdid || sc?.udid !== expectedUdid) {
      return; // Ignore stale out-of-order response from a previous device
    }
    if (Array.isArray(sc?.entries)) {
      setLogs(sc.entries);
      logsUdid = expectedUdid;
      renderLogs();
    }
  } catch {}
}

$('log-filter').addEventListener('input', renderLogs);
$<HTMLInputElement>('log-show-system').addEventListener('change', (e) => {
  showSystemLogs = (e.target as HTMLInputElement).checked;
  renderLogs();
  void runControl('save_prefs', { showSystemLogs });
});
$('btn-close-logs').addEventListener('click', () => {
  $('log-drawer').classList.remove('open');
  $('pill-logs').classList.remove('active');
});

$('btn-attach-logs').addEventListener('click', async () => {
  const activeUdid = snapshot?.activeUdid;
  if (!activeUdid || logsUdid !== activeUdid) {
    showToast('Logs are still loading for this simulator…');
    return;
  }
  try {
    const devName = snapshot?.activeDevice?.name || 'Simulator';
    const filter = ($<HTMLInputElement>('log-filter').value || '').trim();
    const lines = getFilteredLogs().map((l) => `${l.ts} [${l.level}] ${l.process}: ${l.message}`);
    const body =
      lines.length > 0
        ? `# Simulator: ${devName} (${activeUdid}), ${showSystemLogs ? 'all processes' : 'apps installed on the simulator'}${filter ? ` (filter: ${filter})` : ''}\n${lines.join('\n')}`
        : `# Simulator: ${devName} (${activeUdid})\n(no log lines matched current view)`;

    const saved: any = await app.callServerTool({ name: 'app_save_logs', arguments: { text: body } });
    const uri = saved?.structuredContent?.uri;
    if (!uri) throw new Error('Failed to snapshot logs');

    await app.updateModelContext({
      content: [
        { type: 'text', text: `[iOS Simulator] Attached immutable log snapshot (${lines.length} lines) from ${devName}` },
        { type: 'resource_link', uri, name: uri.split('/').pop() || 'logs.txt', mimeType: 'text/plain' },
      ] as any,
    });
    showToast('Log snapshot attached to chat!');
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

async function runControl(action: string, payload?: Record<string, unknown>) {
  try {
    const args: Record<string, unknown> = { action, payload };
    if (action !== 'save_prefs') {
      const activeUdid = snapshot?.activeUdid ?? null;
      if (!activeUdid || !displayedFrameUdid || displayedFrameUdid !== activeUdid) {
        showToast('Waiting for simulator screen…');
        return null;
      }
      args.expectedUdid = displayedFrameUdid;
    }
    const ticket = takeSnapshotTicket();
    const res: any = await app.callServerTool({ name: 'app_control', arguments: args });
    if (res?.isError) {
      const msg = res?.content?.[0]?.text || `Action "${action}" failed`;
      showToast(msg);
      return null;
    }
    if (res?.structuredContent && res.structuredContent.env) {
      applySnapshotFrom(ticket, res.structuredContent as PrivateAppSnapshot);
    }
    return res?.structuredContent ?? null;
  } catch (err: any) {
    showToast(String(err?.message || err));
    return null;
  }
}

document.querySelectorAll<HTMLButtonElement>('[data-act]').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const act = btn.dataset.act!;
    if (act === 'appearance-dark' || act === 'appearance-light') {
      const appearance = act === 'appearance-dark' ? 'dark' : 'light';
      const ok = await runControl('appearance', { appearance });
      if (ok) showToast(`Appearance set to ${appearance}`);
    } else if (act === 'statusbar-clean') {
      const ok = await runControl('status_bar', { time: '9:41', batteryLevel: 100, batteryState: 'charged', wifiBars: 3 });
      if (ok) showToast('Status bar set to 9:41');
    } else if (act === 'rotate-left' || act === 'rotate-right') {
      rotateDevice(act === 'rotate-left' ? 'left' : 'right');
    } else if (act === 'shutdown') {
      const ok = await runControl('shutdown');
      if (ok) showToast('Simulator shut down');
    } else if (act === 'toggle-demo') {
      await toggleDemoMode(!snapshot?.demoMode);
    } else if (act === 'zoom-fit') {
      setZoom('fit');
    } else if (act === 'zoom-100') {
      setZoom(1);
    } else if (act === 'toggle-bezel') {
      setShowBezel(!showBezel);
      $('bezel').classList.toggle('frameless', !showBezel);
      layoutDeviceFrame();
      updateBezelTouchable();
      applyZoom();
      await runControl('save_prefs', { showBezel });
    } else if (act === 'toggle-logs') {
      $('log-drawer').classList.toggle('open');
      $('pill-logs').classList.toggle('active', $('log-drawer').classList.contains('open'));
      renderLogs();
    } else if (act === 'copy-state') {
      const sanitized = snapshot
        ? {
            env: snapshot.env,
            capabilities: snapshot.capabilities,
            demoMode: snapshot.demoMode,
            devices: snapshot.devices,
            activeUdid: snapshot.activeUdid,
            activeDevice: snapshot.activeDevice,
            prefs: snapshot.prefs,
          }
        : null;
      await navigator.clipboard.writeText(JSON.stringify(sanitized, null, 2));
      showToast('State JSON copied (credentials redacted)');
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

/** The simulator list: booted ones first, iPhones before iPads, the active one checked. */
function renderDeviceMenu(next: PrivateAppSnapshot) {
  const active = next.devices.find((d) => d.udid === next.activeUdid);
  $('device-picker-label').textContent = active
    ? `${active.name} · ${active.runtime}${active.state === 'Booting' ? ' (booting…)' : ''}`
    : 'Choose simulator';
  const byFamily = (a: DeviceInfo, b: DeviceInfo) =>
    Number(a.family === 'ipad') - Number(b.family === 'ipad') || a.name.localeCompare(b.name, undefined, { numeric: true });
  const running = next.devices.filter((d) => d.state === 'Booted' || d.state === 'Booting').sort(byFamily);
  const others = next.devices.filter((d) => d.state !== 'Booted' && d.state !== 'Booting').sort(byFamily);
  const item = (d: DeviceInfo) =>
    `<button class="device" data-udid="${escapeHtml(d.udid)}"><span class="check">${d.udid === next.activeUdid ? '✓' : ''}</span>` +
    `<span class="name">${escapeHtml(d.name)}${d.state === 'Booting' ? ' (booting…)' : ''}</span><span class="runtime">${escapeHtml(d.runtime)}</span></button>`;
  $('device-menu').innerHTML =
    next.devices.length === 0
      ? '<div class="empty">No iPhone or iPad simulators</div>'
      : (running.length ? `<div class="group">Booted <span class="dot"></span></div>${running.map(item).join('')}` : '') +
        (running.length && others.length ? '<div class="sep"></div>' : '') +
        (others.length ? `<div class="group">Available (will boot)</div>${others.map(item).join('')}` : '');
}

$('device-menu').addEventListener('click', (e) => {
  const button = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-udid]');
  if (!button) return;
  $('device-menu').classList.remove('open');
  void selectDevice(button.dataset.udid!);
});

// Opening the list shows the current simulator; Escape closes it.
$('device-picker').addEventListener('click', () => {
  requestAnimationFrame(() => $('device-menu').querySelector('button.device .check:not(:empty)')?.parentElement?.scrollIntoView({ block: 'nearest' }));
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') $('device-menu').classList.remove('open');
});

async function selectDevice(udid: string) {
  if (!udid || udid === snapshot?.activeUdid) return;
  setDisplayedFrameUdid(null);  // Immediately gate input until new simulator boots & emits a frame
  // Show the chosen device's frame now; the server's answer follows.
  const found = snapshot?.devices.find((d) => d.udid === udid);
  if (snapshot && found) {
    const chosen = found.state === 'Shutdown' ? { ...found, state: 'Booting' } : found;
    const devices = snapshot.devices.map((d) => (d.udid === udid ? chosen : d));
    applySnapshotFrom(takeSnapshotTicket(), { ...snapshot, devices, activeUdid: udid, activeDevice: chosen });
  }
  try {
    const ticket = takeSnapshotTicket();
    const res: any = await app.callServerTool({ name: 'app_select_device', arguments: { udid, boot: true } });
    if (res?.structuredContent) applySnapshotFrom(ticket, res.structuredContent as PrivateAppSnapshot);
  } catch (err: any) {
    showToast(String(err?.message || err));
  }
}

$('btn-boot').addEventListener('click', async () => {
  const button = $<HTMLButtonElement>('btn-boot');
  if (!snapshot?.activeUdid || button.disabled) return;
  button.disabled = true;  // the server reports the device as Booting until it is up
  button.textContent = 'Booting…';
  setDisplayedFrameUdid(null);
  try {
    const ticket = takeSnapshotTicket();
    const res: any = await app.callServerTool({
      name: 'app_select_device',
      arguments: { udid: snapshot.activeUdid, boot: true },
    });
    if (res?.structuredContent) applySnapshotFrom(ticket, res.structuredContent as PrivateAppSnapshot);
  } catch (err: any) {
    showToast(String(err?.message || err));
    button.disabled = false;
    button.textContent = 'Boot';
  }
});

$('btn-zoom-out').addEventListener('click', () => {
  setZoom(+(Math.max(0.5, (typeof zoomFactor === 'number' ? zoomFactor : 0.85) - 0.15)).toFixed(2));
});
$('btn-zoom-in').addEventListener('click', () => {
  setZoom(+(Math.min(1.6, (typeof zoomFactor === 'number' ? zoomFactor : 0.85) + 0.15)).toFixed(2));
});
$('btn-zoom-fit').addEventListener('click', () => setZoom('fit'));
$('btn-zoom-100').addEventListener('click', () => setZoom(1));
$('btn-exit-demo').addEventListener('click', () => void toggleDemoMode(false));

$('axe-banner-copy').addEventListener('click', async () => {
  const cmd = $('axe-banner-copy').dataset.copy || 'brew install cameroncooke/axe/axe';
  try {
    await navigator.clipboard.writeText(cmd);
    showToast('AXe install command copied');
  } catch {
    showToast(cmd);
  }
});
$('axe-banner-recheck').addEventListener('click', async () => {
  await refreshState(true);
  if (snapshot?.env.axeInstalled) {
    showToast('AXe detected — interactive mode enabled!');
  } else {
    showToast('AXe not detected on PATH yet');
  }
});
$('update-banner-dismiss').addEventListener('click', () => {
  updateBannerDismissed = true;
  $('update-banner').classList.remove('visible');
});
$('axe-banner-dismiss').addEventListener('click', () => {
  axeBannerDismissed = true;
  $('axe-banner').classList.remove('visible');
});
$('cap-badge').addEventListener('click', () => {
  if (snapshot && !snapshot.demoMode && snapshot.env.state === 'ready' && !snapshot.capabilities.accessibilityTree) {
    axeBannerDismissed = false;
    $('axe-banner').classList.add('visible');
  }
});

$('pill-home').addEventListener('click', () => void sendManualInput({ type: 'button', button: 'home' }));
$('pill-rotate-left').addEventListener('click', () => rotateDevice('left'));
$('pill-rotate-right').addEventListener('click', () => rotateDevice('right'));
for (const [id, position] of FOLD_BUTTONS) $(id).addEventListener('click', () => foldDevice(position));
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
    applySnapshotFrom(takeSnapshotTicket(), { ...sc, wsUrl: wsUrlPrivate, httpUrl: null, port: 0 } as PrivateAppSnapshot);
    if (!wsUrlPrivate) {
      void refreshState(false);
    }
  }
};

app.onhostcontextchanged = (ctx: any) => {
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function init() {
  await initVideoSupport();
  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  await refreshState(false);
}

void init();
