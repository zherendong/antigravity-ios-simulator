import crypto from 'node:crypto';
import http from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import type { DeviceInfo, FoldScreen, FoldState, FramePayload, HardwareButton, LogEntry, Orientation, PublicAppSnapshot, VideoChunk, VideoConfig } from '../shared/types.js';
import type { FrameStreamHandle, VideoStreamHandle } from '../driver/backend.js';
import { LEFT_SHIFT, resolveHidKey, splitUtf8, textToKeyStrokes } from '../driver/hid-keys.js';
import type { SimInputSession } from '../driver/sim-input.js';
import { isLandscape, toPanelPoint, toPortraitOrLandscape, type UIKitOrientation } from '../shared/orientation.js';
import type { BackendManager } from '../driver/manager.js';
import { SimulatorFolderWatch } from '../driver/simulator-folder.js';
import type { SimulatorClaims } from '../driver/simulator-claim.js';

const MIME_TAG: Record<FramePayload['mimeType'], number> = {
  'image/jpeg': 1,
  'image/png': 2,
  'image/bmp': 3,
};
/**
 * Binary tag for an H.264 access unit: [4][udidLen][udid][flags][8-byte BE timestamp µs][AVCC bytes]. Flags: bit 0 a
 * keyframe; bits 1 and 2 the foldable screen the stream captures (cover, inner), neither for a device with one screen.
 */
const VIDEO_TAG = 4;
const VIDEO_KEY_FLAG = 1;
const VIDEO_SCREEN_FLAG: Record<FoldScreen, number> = { cover: 2, inner: 4 };
/** The shares of a screen's size the video is encoded at (see encodeScale). */
const ENCODE_SCALES = [0.5, 0.75, 1];
/**
 * Parts of the state that reach the panes in messages of their own as they change, many times a second while the
 * hinge moves: a change in them alone does not push the state (it carries their newest values when it is pushed).
 */
const LIVE_STATE_FIELDS = new Set(['hinge']);
/** The state as the panes see it, without its version (see SimulatorWsHub.setStateSource). */
export type AppState = Omit<PublicAppSnapshot, 'stateVersion'>;
/** A pane that has not said how large it draws this long after connecting is taken to draw at full size. */
const VIEW_SCALE_GRACE_MS = 1000;
/** Log lines go to the panes together this often, at most this many at a time (a pane keeps 1000). */
const LOG_BATCH_MS = 150;
const MAX_LOG_BATCH = 1000;
/** A viewer with more than this still buffered is skipped (and resynced on a later keyframe). */
const MAX_BUFFERED_BYTES = 512 * 1024;
/** A skipped viewer resumes once it has no more than this buffered, checked this often. */
const DRAINED_BYTES = 128 * 1024;
const DRAIN_CHECK_MS = 50;

/** One H.264 stream: the active simulator's screen, or one of a foldable's two screens. */
interface VideoStream {
  handle: VideoStreamHandle;
  udid: string;
  screen?: FoldScreen;
  /** The share of the screen's size it is encoded at (see ENCODE_SCALES). */
  scale: number;
  /** The stream's format, sent to each viewer before its frames. */
  config: (VideoConfig & { udid: string; screen?: FoldScreen }) | null;
}
/** A video stream's key: its foldable screen, or `main`. */
type VideoKey = FoldScreen | 'main';
const videoKey = (screen?: FoldScreen): VideoKey => screen ?? 'main';

interface ClientState {
  /** The pane can decode H.264 (declared with ?video=h264 when it connects). */
  h264: boolean;
  /**
   * The pane draws both of a foldable's screens (declared with ?screens=both): it gets both screens' video. Otherwise
   * it gets the screen in use only.
   */
  bothScreens: boolean;
  /** The video streams this viewer has had a keyframe of; frames of the others are withheld until their next one. */
  keyed: Set<VideoKey>;
  /** Video streams paused for this viewer while it drains what it has buffered (see sendVideoChunk). */
  backedUp: Set<VideoKey>;
  drainWatch: NodeJS.Timeout | null;
  /** The pane takes log lines in batches (declared with ?logs=batched); otherwise one message a line. */
  logBatches: boolean;
  /**
   * The pane takes the server's state as it changes (declared with ?state=push). Otherwise it is told the state changed
   * and asks for it.
   */
  pushState: boolean;
  /**
   * How large the pane draws the screen, as a share of the screen's own pixels (from `view_scale` messages); null
   * until it says. A pane that has not said within VIEW_SCALE_GRACE_MS of connecting gets the full size.
   */
  viewScale: number | null;
  connectedAt: number;
  /** The finger this pane currently has down on the simulator, if any. */
  touch: TouchGesture | null;
}

/**
 * One finger-down-to-lift gesture from a pane. When the in-simulator helper (native/sim-input) can reach the
 * simulator's touchscreen, every phase goes straight to it (well under a millisecond per event). Otherwise the
 * gesture uses AXe as follows, which also wakes the simulator's input daemon so later gestures can go direct.
 * A short gesture is replayed as one tap or swipe when the finger
 * lifts (fast, and a flick keeps its speed). A finger held longer goes live: down at the press point, then the
 * newest positions, then the lift, so drags follow the pointer and long presses work. The split exists because
 * a live finger-down through AXe costs ~300 ms while its moves cost ~17-45 ms.
 */
/**
 * A gesture delivered by the in-simulator helper. Points arrive in the upright screen the pane shows (landscape
 * when the app on screen is); the orientation is fixed when the finger goes down so one gesture never jumps.
 */
interface DirectTouchRoute {
  session: SimInputSession;
  width: number;
  height: number;
  orientation: UIKitOrientation | null;
}

function directRoute(session: SimInputSession, device: DeviceInfo): DirectTouchRoute {
  const orientation = session.interfaceOrientation;
  const short = Math.min(device.screenPoints.width, device.screenPoints.height);
  const long = Math.max(device.screenPoints.width, device.screenPoints.height);
  const landscape = isLandscape(orientation);
  return { session, orientation, width: landscape ? long : short, height: landscape ? short : long };
}

/**
 * Gestures starting this close to the upright screen's edges are system edge gestures; the bottom band covers
 * the home indicator, about 8 pt above the edge, and stays below tab bar buttons.
 */
const EDGE_PT = 10;
const BOTTOM_EDGE_PT = 16;

function startsAtEdge(route: DirectTouchRoute, x: number, y: number): boolean {
  return x <= EDGE_PT || x >= route.width - EDGE_PT || y <= EDGE_PT || y >= route.height - BOTTOM_EDGE_PT;
}

function sendDirectPair(route: DirectTouchRoute, phase: 'down' | 'move' | 'up', a: Point, b: Point): void {
  const panel = (p: Point) => toPanelPoint(p.x / route.width, p.y / route.height, route.orientation);
  route.session.twoFingers(phase, panel(a), panel(b));
}

type Point = { x: number; y: number };

/** `gesture`: a drag that may be a system edge gesture, unlike a tap, which a touchscreen never marks so. */
function sendDirect(route: DirectTouchRoute, phase: 'down' | 'move' | 'up', x: number, y: number, gesture = true): void {
  const p = toPanelPoint(x / route.width, y / route.height, route.orientation);
  if (phase === 'down') route.session.down(p.x, p.y, gesture && startsAtEdge(route, x, y));
  else route.session[phase](p.x, p.y);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** How long input waits for a just-started helper's input session before using the driver instead. */
const HELPER_READY_MS = 2000;
/**
 * The wait when the driver cannot send input (AXe is not installed): input services appear several seconds after
 * a simulator boots, and the driver would only fail.
 */
const HELPER_READY_NO_FALLBACK_MS = 12_000;
/** The helper delivers keys this far apart (see sim-input.m). */
const KEY_GAP_MS = 8;

/** A fold moves the hinge over this long, then waits up to FOLD_WAIT_MS for SpringBoard to move to the screen to expect. */
const FOLD_SWEEP_MS = 500;
const FOLD_WAIT_MS = 2000;
/** A fold that SpringBoard did not follow moves the hinge all the way and back, each over this long. */
const NUDGE_MS = 300;
/** Both screens light while the hinge moves; screens settled this long after it stopped mean SpringBoard stays. */
const SETTLE_GRACE_MS = 300;
/**
 * A dragged slider's moves come at most every 120 ms; each moves the hinge over a little longer, so the hinge does not
 * rest mid-drag (SpringBoard takes a rest for the end of a move).
 */
const QUICK_MOVE_MS = 150;
/** A foldable put to sleep is woken this long after, when a fold left SpringBoard on the other screen. */
const WAKE_AFTER_SLEEP_MS = 1000;
/**
 * How long a fold waits, after waking the device, for the screen the hinge calls for to be in use: waking moves
 * SpringBoard there, but that screen can light several seconds later (measured on an iPhone Duo: 4.3 s after the press).
 */
const WAKE_SWITCH_MS = 6000;
/** Hinge readings trail a move by up to a few seconds; until then the angle asked for stands. */
const HINGE_SETTLE_MS = 3000;
/** Which of a foldable's screens is in use is re-read this often, and every SCREEN_FAST_MS for a while after a fold or a button press. */
const SCREEN_CHECK_MS = 3000;
/**
 * With both of a foldable's screens on video, a screen not in use that draws starts a read of the screens (at most
 * this often, see screenDrew), and the periodic read only covers what that misses.
 */
const SCREEN_DRAWN_CHECK_MS = 1000;
const SCREEN_IDLE_CHECK_MS = 15_000;
const SCREEN_FAST_MS = 250;
/**
 * A read of the screens (devicectl, about 0.07 s of CPU) begun this recently answers anyone else who asks: the screen
 * watch and a fold's wait each read every SCREEN_FAST_MS, and would otherwise read back to back.
 */
const SCREEN_READ_GAP_MS = 200;

/** How long rotate() waits for the app on screen to follow a device rotation (an app just launched can take seconds). */
const ROTATE_WAIT_MS = 2500;

interface TouchGesture {
  udid: string;
  /** Delivered straight through the in-simulator helper (no AXe), with positions normalized to the screen. */
  direct: DirectTouchRoute | null;
  startX: number;
  startY: number;
  lastX: number;
  lastY: number;
  startedAt: number;
  /** Set once the gesture goes live; resolves to the driver's contact id, or null if the finger-down failed. */
  contact: Promise<string | null> | null;
  holdTimer: NodeJS.Timeout | null;
  /** Positions not yet sent to the live finger, oldest first; capped so the finger never falls far behind. */
  queue: Array<{ x: number; y: number }>;
  pump: Promise<void> | null;
  /** The second finger of a two-finger gesture (pinch, two-finger drag), which only the helper can deliver. */
  second: { x: number; y: number } | null;
}

/** Below this distance (in points) a gesture counts as a tap. */
const TAP_SLOP_PT = 8;
/** A finger still down after this long goes live; quicker gestures are replayed on lift. */
const LIVE_AFTER_MS = 120;
/** At most this many positions wait for the live finger; older ones are dropped to keep up. */
const MAX_QUEUED_MOVES = 2;

/** With no pane open, the input helper stops this long after a tool last needed it (see scheduleIdleStop). */
const IDLE_HELPER_MS = 60_000;
/**
 * While panes are open, how often the simulators are listed anyway, in case a change in simctl's folder was missed
 * (see SimulatorFolderWatch); and how often when the folder cannot be followed.
 */
const DEVICE_CHECK_MS = 30_000;
/**
 * After the last pane closes, how long what it used keeps running (see linger): a pane opened again meanwhile, as when
 * the user switches tabs or the host reloads it, shows the screen at once instead of starting the helpers again.
 */
const PANE_LINGER_MS = 30_000;
const DEVICE_POLL_MS = 3000;
/** A helper that stopped while panes are open starts again after this long, doubling each time up to RESTART_MAX_MS. */
const RESTART_FIRST_MS = 1000;
const RESTART_MAX_MS = 30_000;
/** A helper that ran this long before stopping starts the doubling over. */
const HEALTHY_RUN_MS = 60_000;

/** Starts a helper again after it stops on its own: soon at first, less often while it keeps stopping. */
class RestartBackoff {
  private failures = 0;
  private timer: NodeJS.Timeout | null = null;
  constructor(private readonly restart: () => void) {}

  /** The helper stopped on its own after running `ranMs`. */
  stopped(ranMs: number): void {
    if (ranMs >= HEALTHY_RUN_MS) this.failures = 0;
    const wait = Math.min(RESTART_MAX_MS, RESTART_FIRST_MS * 2 ** this.failures++);
    this.cancel();
    this.timer = setTimeout(() => {
      this.timer = null;
      this.restart();
    }, wait);
    this.timer.unref?.();
  }

  cancel(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}

export class SimulatorWsHub {
  readonly token = crypto.randomBytes(16).toString('hex');
  private readonly server: http.Server;
  private readonly wss: WebSocketServer;
  private readonly clients = new Set<WebSocket>();
  private readonly clientState = new Map<WebSocket, ClientState>();
  private frameHandle: FrameStreamHandle | null = null;
  /**
   * The running H.264 streams: one, or for a foldable one per screen. Both of a foldable's screens stream all along: a
   * screen draws nothing while it is dark, and a stream started while the hinge moves gets no frames until SpringBoard
   * has settled, so only a stream already running shows a screen lighting up during a fold.
   */
  private readonly videos = new Map<VideoKey, VideoStream>();
  /** Whether the panes' log follows iOS system processes too (see setLogScope). */
  private logsIncludeSystem = false;
  /** Log lines waiting to go to the panes (see queueLog). */
  private pendingLogs: { udid: string; entries: LogEntry[] } | null = null;
  private logFlush: NodeJS.Timeout | null = null;
  /** The H.264 helper failed for this simulator; use image frames until the stream is restarted. */
  private videoFailedUdid: string | null = null;
  /** The simulator whose screens were read before its video started (see ensureFrameStream). */
  private screensRead: string | null = null;
  /** When a tool last needed the input helper, and the timer that stops it when no pane is open (see scheduleIdleStop). */
  private lastHelperUse = 0;
  private helperIdle: NodeJS.Timeout | null = null;
  /** Stops what the panes used, once the last one has been closed for PANE_LINGER_MS (see linger). */
  private lingerTimer: NodeJS.Timeout | null = null;
  /** Video and input helpers that stop on their own while panes are open are started again (see RestartBackoff). */
  private readonly videoRestart = new RestartBackoff(() => {
    if (this.clients.size === 0) return;
    this.videoFailedUdid = null;
    this.ensureFrameStream();  // back from image frames to video
  });
  private readonly inputRestart = new RestartBackoff(() => {
    if (this.clients.size > 0) this.ensureSimInput();
  });
  /** In-simulator touch helper for the active simulator, while panes are connected. */
  private simInput: SimInputSession | null = null;
  /** Counts fold requests per simulator: a newer one cancels what an older one still meant to do. */
  private foldRequests = new Map<string, number>();
  /** The hinge angle last asked for per simulator, and until when its own (trailing) readings are ignored. */
  private hingeAsked = new Map<string, { degrees: number; until: number }>();
  /** Re-reads which of the active foldable's screens is in use while its helper runs (see watchScreens). */
  private screenWatch: NodeJS.Timeout | null = null;
  private screenWatchUdid: string | null = null;
  private screenFastUntil = 0;
  private screenCheck: Promise<void> | null = null;
  /** When a screen not in use drawing last started a read of the screens (see screenDrew). */
  private drawnCheckAt = 0;
  /** The simulator and start of the last read of its screens (see SCREEN_READ_GAP_MS). */
  private lastScreenRead: { udid: string; at: number } = { udid: '', at: 0 };
  /** The newest orientation report from the helper, sent to panes as it changes and when they connect. */
  private lastOrientation: { udid: string; device: UIKitOrientation | null; screen: UIKitOrientation | null; fold?: FoldScreen } | null = null;
  /**
   * While panes are connected, the simulators are listed again when simctl's folder shows one booted, shut down,
   * created or deleted (in Simulator.app, Xcode or another tool too), so the change reaches the panes and the streams.
   */
  private readonly folderWatch = new SimulatorFolderWatch(() => void this.checkActiveDevice());
  private deviceWatch: NodeJS.Timeout | null = null;
  private deviceWatchBusy = false;
  private deviceWatchAgain = false;
  private lastDeviceKey: string | null = null;
  /** Builds the state the panes show (see setStateSource), the last one pushed (see currentState), and its version. */
  private stateSource: (() => AppState) | null = null;
  private pushedState = '';
  private stateVersion = 0;
  private statePush: NodeJS.Immediate | null = null;
  private port = 0;

  /**
   * `idleHelperMs`: with no pane open, how long after its last use by a tool the input helper (and the screen reads it
   * drives) keeps running (IDLE_HELPER_MS unless given). `paneLingerMs`: how long what the panes used keeps running
   * after the last one closes (PANE_LINGER_MS unless given; see linger). `claims`: shared with the other copies of the
   * plugin on this Mac, so that only one runs an input helper in a simulator (see SimulatorClaims).
   */
  constructor(
    private readonly manager: BackendManager,
    private readonly options: { idleHelperMs?: number; paneLingerMs?: number; claims?: SimulatorClaims } = {},
  ) {
    options.claims?.watch((udid) => {
      if (this.simInput?.udid !== udid) return;
      // Another copy of the plugin (another window) drives the simulator now; input from here takes it back.
      this.stopSimInput();
      this.broadcastJson({ type: 'notice', message: 'Another window is driving this simulator now; using it here takes it back.' });
    });
    this.server = http.createServer((req, res) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', '*');
      res.setHeader('Access-Control-Allow-Private-Network', 'true');

      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }

      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (url.pathname === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, clients: this.clients.size, activeUdid: this.manager.getActiveUdid() }));
        return;
      }

      res.writeHead(404);
      res.end('not found');
    });

    this.wss = new WebSocketServer({ noServer: true });

    this.server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (url.pathname !== '/ws' || url.searchParams.get('token') !== this.token) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.wss.emit('connection', ws, req);
      });
    });

    this.wss.on('connection', (ws, req) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      this.handleConnection(ws, {
        h264: url.searchParams.get('video') === 'h264',
        bothScreens: url.searchParams.get('screens') === 'both',
        logBatches: url.searchParams.get('logs') === 'batched',
        pushState: url.searchParams.get('state') === 'push',
      });
    });
  }

  /**
   * Listens on loopback: on `preferredPort` (the port it had before a restart) when that is free, else on any port.
   * A pane allows connections only to the port it was loaded with (its content security policy), so after the
   * launcher swaps in a new server, panes still open reconnect only if the port stayed the same.
   */
  async start(preferredPort?: number): Promise<number> {
    const listen = (port: number) =>
      new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => {
          this.server.off('listening', onListening);
          reject(err);
        };
        const onListening = () => {
          this.server.off('error', onError);
          resolve();
        };
        this.server.once('error', onError);
        this.server.once('listening', onListening);
        this.server.listen(port, '127.0.0.1');
      });
    if (preferredPort && preferredPort > 0 && preferredPort < 65536) {
      await listen(preferredPort).catch(() => listen(0));
    } else {
      await listen(0);
    }
    const addr = this.server.address();
    this.port = typeof addr === 'object' && addr ? addr.port : 0;
    return this.port;
  }

  getPort(): number {
    return this.port;
  }

  getWsUrl(): string | null {
    return this.port > 0 ? `ws://127.0.0.1:${this.port}/ws?token=${this.token}` : null;
  }

  getHttpUrl(): string | null {
    return this.port > 0 ? `http://127.0.0.1:${this.port}` : null;
  }

  getClientCount(): number {
    return this.clients.size;
  }

  restartStream(): void {
    this.stopFrameStream();
    this.stopSimInput();
    this.videoFailedUdid = null;
    this.lastDeviceKey = this.deviceKey();
    this.manager.stopLogStream();
    if (this.clients.size > 0) {
      this.ensureFrameStream();
      this.ensureSimInput();
      this.ensureLogStream();
    }
  }

  /** How the state the panes show is built, from what the server already knows (it reads nothing new). */
  setStateSource(source: () => AppState): void {
    this.stateSource = source;
  }

  /**
   * Something the panes show may have changed: once the work under way is done, the state is built and, if it differs
   * from the one last pushed, pushed to the panes (see currentState). Many calls meanwhile make one push.
   */
  publishState(): void {
    if (this.statePush || !this.stateSource) return;
    this.statePush = setImmediate(() => {
      this.statePush = null;
      this.currentState();
    });
  }

  /**
   * The state the panes show, built now, with its version; pushed first when it differs from the one last pushed. The
   * version follows the clock, so a restarted server's states are newer than any its predecessor sent.
   */
  currentState(): PublicAppSnapshot | null {
    if (!this.stateSource) return null;
    const state = this.stateSource();
    const compared = JSON.stringify(state, (name, value) => (LIVE_STATE_FIELDS.has(name) ? undefined : value));
    if (compared !== this.pushedState) {
      this.pushedState = compared;
      this.stateVersion = Math.max(this.stateVersion + 1, Date.now());
      const pushed = JSON.stringify({ type: 'state', state: { ...state, stateVersion: this.stateVersion } });
      const changed = JSON.stringify({ type: 'state_changed' });
      for (const [ws, client] of this.clientState) if (ws.readyState === 1) ws.send(client.pushState ? pushed : changed);
    }
    return { ...state, stateVersion: this.stateVersion };
  }

  broadcastJson(payload: unknown): void {
    const text = JSON.stringify(payload);
    for (const ws of this.clients) {
      if (ws.readyState === 1) {
        ws.send(text);
      }
    }
  }

  /**
   * Whether the panes' log follows iOS system processes too (the pane's "All processes"), not only installed apps.
   * System processes write thousands of lines a second while the device folds, so they are read only when shown.
   */
  setLogScope(includeSystem: boolean): void {
    if (this.logsIncludeSystem === includeSystem) return;
    this.logsIncludeSystem = includeSystem;
    if (this.clients.size > 0) this.ensureLogStream();
  }

  /** Follows the active simulator's log for the panes (a stream already following it with this scope keeps running). */
  private ensureLogStream(): void {
    const udid = this.manager.getActiveUdid();
    if (udid) this.manager.ensureLogStream((entry) => this.queueLog(udid, entry), this.logsIncludeSystem);
  }

  /** A log line for the panes: lines go out together every LOG_BATCH_MS, at most a pane's worth at a time. */
  private queueLog(udid: string, entry: LogEntry): void {
    if (this.pendingLogs && this.pendingLogs.udid !== udid) this.flushLogs();
    const batch = (this.pendingLogs ??= { udid, entries: [] });
    batch.entries.push(entry);
    if (batch.entries.length > MAX_LOG_BATCH) batch.entries.splice(0, batch.entries.length - MAX_LOG_BATCH);
    this.logFlush ??= setTimeout(() => this.flushLogs(), LOG_BATCH_MS);
  }

  private flushLogs(): void {
    if (this.logFlush) clearTimeout(this.logFlush);
    this.logFlush = null;
    const batch = this.pendingLogs;
    this.pendingLogs = null;
    if (!batch) return;
    const together = JSON.stringify({ type: 'logs', udid: batch.udid, entries: batch.entries });
    let oneByOne: string[] | null = null;
    for (const [ws, state] of this.clientState) {
      if (ws.readyState !== 1) continue;
      if (state.logBatches) {
        ws.send(together);
        continue;
      }
      oneByOne ??= batch.entries.map((entry) => JSON.stringify({ type: 'log', udid: batch.udid, entry }));
      for (const text of oneByOne) ws.send(text);
    }
  }

  private handleConnection(ws: WebSocket, declared: { h264: boolean; bothScreens: boolean; logBatches: boolean; pushState: boolean }): void {
    this.clients.add(ws);
    this.stopLingering();
    this.startDeviceWatch();
    const { h264 } = declared;
    const state: ClientState = {
      ...declared, keyed: new Set(), backedUp: new Set(), drainWatch: null, touch: null, viewScale: null, connectedAt: Date.now(),
    };
    // A pane says how large it draws within moments of connecting; one that does not (an older pane) gets the full size.
    setTimeout(() => {
      if (this.clientState.get(ws) === state && state.viewScale === null) this.applyEncodeScale();
    }, VIEW_SCALE_GRACE_MS).unref?.();
    // Built before this pane is listed, so a state new to everyone goes to the others and once (below) to it.
    const current = state.pushState ? this.currentState() : null;
    this.clientState.set(ws, state);
    ws.send(
      JSON.stringify({
        type: 'hello',
        activeUdid: this.manager.getActiveUdid(),
        capabilities: this.manager.getCapabilities(),
        // Message types this server understands beyond tap/swipe; a pane only uses what is listed here.
        features: { touch: true, twoFingers: true, hinge: true, viewScale: true },
      }),
    );
    if (current) ws.send(JSON.stringify({ type: 'state', state: current }));
    if (this.lastOrientation && this.lastOrientation.udid === this.manager.getActiveUdid()) {
      ws.send(JSON.stringify({ type: 'orientation', ...this.lastOrientation }));
    }

    if (h264) {
      // Join the running video streams: decoder config first, then frames from the next keyframe on.
      for (const stream of this.videos.values()) {
        if (!this.viewerGets(state, stream)) continue;
        if (stream.config) ws.send(JSON.stringify({ type: 'video_config', ...stream.config }));
        stream.handle.requestKeyframe();
      }
    }
    this.ensureFrameStream();
    this.ensureSimInput();
    this.ensureLogStream();

    ws.on('message', async (raw, isBinary) => {
      if (isBinary) return;
      try {
        const msg = JSON.parse(raw.toString('utf8'));
        if (msg?.type === 'touch') {
          this.handleTouch(ws, state, msg);
          return;
        }
        if (msg?.type === 'view_scale') {
          // How large the pane now draws the screen: the video is encoded no larger than the largest pane needs.
          const scale = Number(msg.scale);
          state.viewScale = Number.isFinite(scale) && scale > 0 ? scale : null;
          this.applyEncodeScale();
          return;
        }
        if (msg?.type === 'request_keyframe') {
          // A decoder of the pane's lost sync (error or backlog): resend that stream (all, unnamed) from a fresh keyframe.
          const screen = msg.screen === 'cover' || msg.screen === 'inner' ? msg.screen : undefined;
          for (const [key, stream] of this.videos) {
            if (screen && stream.screen !== screen) continue;
            state.keyed.delete(key);
            stream.handle.requestKeyframe();
          }
          return;
        }
        await this.handleClientCommand(ws, msg);
      } catch (err: any) {
        ws.send(JSON.stringify({ type: 'error', message: String(err?.message || err) }));
      }
    });

    ws.on('close', () => {
      if (state.drainWatch) clearInterval(state.drainWatch);
      if (state.touch) {
        const open = state.touch;
        state.touch = null;
        void this.finishTouch(null, open);  // never leave a finger down on the simulator
      }
      this.clients.delete(ws);
      this.clientState.delete(ws);
      this.applyEncodeScale();
      if (this.clients.size === 0) {
        this.linger();
      } else {
        this.ensureFrameStream();  // the remaining viewers may all decode H.264 now
      }
    });
  }

  /**
   * The last pane closed: for PANE_LINGER_MS what it used keeps running, so a pane opened meanwhile shows the screen at
   * once. The video helpers stay attached to the screens but encode nothing (a screen that keeps changing costs no
   * encoding); the input helper, the log stream and the simulator folder watch stay as they are. Screenshot frames,
   * which cost a capture each, stop now. Then everything stops.
   */
  private linger(): void {
    if (this.frameHandle) {
      this.frameHandle.stop();
      this.frameHandle = null;
    }
    for (const stream of this.videos.values()) stream.handle.setPaused?.(true);
    if (this.lingerTimer) clearTimeout(this.lingerTimer);
    this.lingerTimer = setTimeout(() => {
      this.lingerTimer = null;
      if (this.clients.size > 0) return;
      this.stopFrameStream();
      this.stopSimInput();
      this.manager.stopLogStream();
      this.stopDeviceWatch();
    }, this.options.paneLingerMs ?? PANE_LINGER_MS);
    this.lingerTimer.unref?.();
  }

  /** A pane connected while what the last one used was still running: it runs on, encoding again. */
  private stopLingering(): void {
    if (!this.lingerTimer) return;
    clearTimeout(this.lingerTimer);
    this.lingerTimer = null;
    for (const stream of this.videos.values()) stream.handle.setPaused?.(false);
  }

  /** Touch phases from the pane: down, moves, up, in order (see TouchGesture for the live/replay split). */
  private handleTouch(ws: WebSocket, state: ClientState, msg: any): void {
    const x = Number(msg.x);
    const y = Number(msg.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    const x2 = Number(msg.x2);
    const y2 = Number(msg.y2);
    const second = msg.x2 !== undefined && Number.isFinite(x2) && Number.isFinite(y2) ? { x: x2, y: y2 } : null;

    if (msg.phase === 'down') {
      const udid = this.manager.getActiveUdid();
      if (!udid || msg.expectedUdid !== udid) {
        ws.send(JSON.stringify({ type: 'ack', seq: msg.seq, ok: false, stale: true, error: 'Ignored stale input while simulator screen updates.' }));
        return;
      }
      if (state.touch) {
        const lost = state.touch;  // a lift never arrived: release the old finger first
        state.touch = null;
        void this.finishTouch(null, lost);
      }
      const gesture: TouchGesture = {
        udid,
        direct: null,
        startX: x,
        startY: y,
        lastX: x,
        lastY: y,
        startedAt: Date.now(),
        contact: null,
        holdTimer: null,
        queue: [],
        pump: null,
        second,
      };
      const device = this.manager.getActiveDevice();
      const helperReady = this.simInput?.udid === udid && this.simInput.touchscreenReady && device;
      // No helper (another window took the simulator, or it stopped): this touch goes through the driver, and the
      // helper starts for the next ones.
      if (this.simInput?.udid !== udid) this.ensureSimInput();
      if (second && !helperReady) {
        ws.send(JSON.stringify({ type: 'ack', seq: msg.seq, ok: false, error: "Two-finger gestures need the plugin's input helper, which is not ready yet." }));
        return;
      }
      if (helperReady) {
        gesture.direct = directRoute(this.simInput!, device!);
        if (second) sendDirectPair(gesture.direct, 'down', { x, y }, second);
        else sendDirect(gesture.direct, 'down', x, y);
      } else if (this.manager.getBackend().touchDown) {
        gesture.holdTimer = setTimeout(() => this.goLive(gesture), LIVE_AFTER_MS);
      }
      state.touch = gesture;
      return;
    }

    const gesture = state.touch;
    if (!gesture) return;
    gesture.lastX = x;
    gesture.lastY = y;
    if (gesture.second && second) gesture.second = second;
    if (msg.phase === 'move') {
      if (gesture.direct && gesture.second) {
        sendDirectPair(gesture.direct, 'move', { x, y }, gesture.second);
        return;
      }
      if (gesture.direct) {
        sendDirect(gesture.direct, 'move', x, y);
        return;
      }
      if (!gesture.contact) return;  // not live yet: the live finger catches up when it starts
      gesture.queue.push({ x, y });
      if (gesture.queue.length > MAX_QUEUED_MOVES) gesture.queue.splice(0, gesture.queue.length - MAX_QUEUED_MOVES);
      this.pumpTouchMoves(gesture);
    } else if (msg.phase === 'up') {
      state.touch = null;
      void this.finishTouch(ws, gesture, msg.seq);
    }
  }

  /** Put the finger down at the press point and catch up to where the pointer is now. */
  private goLive(gesture: TouchGesture): void {
    if (gesture.holdTimer) clearTimeout(gesture.holdTimer);
    gesture.holdTimer = null;
    const backend = this.manager.getBackend();
    if (gesture.contact || !backend.touchDown) return;
    gesture.contact = backend.touchDown(gesture.udid, gesture.startX, gesture.startY).catch(() => null);
    if (gesture.lastX !== gesture.startX || gesture.lastY !== gesture.startY) {
      gesture.queue.push({ x: gesture.lastX, y: gesture.lastY });
    }
    this.pumpTouchMoves(gesture);
  }

  private pumpTouchMoves(gesture: TouchGesture): void {
    if (gesture.pump || !gesture.contact) return;
    const contactPromise = gesture.contact;
    gesture.pump = (async () => {
      const contact = await contactPromise;
      const backend = this.manager.getBackend();
      while (contact && backend.touchMove && gesture.queue.length > 0) {
        const next = gesture.queue.shift()!;
        try {
          await backend.touchMove(gesture.udid, contact, next.x, next.y);
        } catch {
          break;
        }
      }
      gesture.pump = null;
    })();
  }

  private async finishTouch(ws: WebSocket | null, gesture: TouchGesture, seq?: unknown): Promise<void> {
    if (gesture.holdTimer) clearTimeout(gesture.holdTimer);
    gesture.holdTimer = null;
    const backend = this.manager.getBackend();
    const { udid, startX, startY, lastX, lastY } = gesture;
    const isTap = Math.hypot(lastX - startX, lastY - startY) < TAP_SLOP_PT;
    this.manager.coordinator.recordHumanStep(
      gesture.second
        ? { kind: 'pinch', summary: `Two-finger gesture ending at (${Math.round(lastX)},${Math.round(lastY)}) and (${Math.round(gesture.second.x)},${Math.round(gesture.second.y)})` }
        : isTap
        ? { kind: 'tap', summary: `Tapped (${Math.round(lastX)}, ${Math.round(lastY)})`, x: Math.round(lastX), y: Math.round(lastY) }
        : { kind: 'swipe', summary: `Swiped (${Math.round(startX)},${Math.round(startY)}) -> (${Math.round(lastX)},${Math.round(lastY)})` },
    );
    try {
      if (gesture.direct) {
        if (gesture.second) sendDirectPair(gesture.direct, 'up', { x: lastX, y: lastY }, gesture.second);
        else sendDirect(gesture.direct, 'up', lastX, lastY);
        ws?.send(JSON.stringify({ type: 'ack', seq, ok: true }));
        return;
      }
      const contact = gesture.contact ? await gesture.contact : null;
      if (contact && backend.touchUp) {
        gesture.queue = gesture.queue.slice(-1);  // only the final position still matters
        while (gesture.pump) await gesture.pump;
        await backend.touchUp(udid, contact, lastX, lastY);
      } else if (isTap) {
        await backend.tap(udid, lastX, lastY);
      } else {
        await backend.swipe(udid, startX, startY, lastX, lastY, Math.max(35, Date.now() - gesture.startedAt));
      }
      ws?.send(JSON.stringify({ type: 'ack', seq, ok: true }));
    } catch (err: any) {
      ws?.send(JSON.stringify({ type: 'ack', seq, ok: false, error: String(err?.message || err) }));
    }
  }

  private async handleClientCommand(ws: WebSocket, msg: any): Promise<void> {
    const udid = this.manager.getActiveUdid();
    if (!udid) {
      ws.send(JSON.stringify({ type: 'ack', seq: msg.seq, ok: false, error: 'No active simulator' }));
      return;
    }

    // Reject stale manual input whose displayed frame belongs to a different simulator
    const expectedUdid = typeof msg.expectedUdid === 'string' ? msg.expectedUdid : '';
    if (!expectedUdid || expectedUdid !== udid) {
      ws.send(
        JSON.stringify({
          type: 'ack',
          seq: msg.seq,
          ok: false,
          stale: true,
          error: 'Ignored stale input while simulator screen updates.',
        }),
      );
      return;
    }

    const backend = this.manager.getBackend();
    try {
      if (msg.type === 'tap') {
        this.manager.coordinator.recordHumanStep({
          kind: 'tap',
          summary: `Tapped (${Math.round(msg.x)}, ${Math.round(msg.y)})`,
          x: Math.round(msg.x),
          y: Math.round(msg.y),
        });
        if (!(await this.tapDirect(udid, Number(msg.x), Number(msg.y)))) await backend.tap(udid, Number(msg.x), Number(msg.y));
      } else if (msg.type === 'swipe') {
        this.manager.coordinator.recordHumanStep({
          kind: 'swipe',
          summary: `Swiped (${Math.round(msg.fromX)},${Math.round(msg.fromY)}) -> (${Math.round(msg.toX)},${Math.round(msg.toY)})`,
        });
        const swipe = [Number(msg.fromX), Number(msg.fromY), Number(msg.toX), Number(msg.toY), msg.durationMs ? Number(msg.durationMs) : 200] as const;
        if (!(await this.swipeDirect(udid, ...swipe))) await backend.swipe(udid, ...swipe);
      } else if (msg.type === 'type') {
        this.manager.coordinator.recordHumanStep({
          kind: 'type',
          summary: `Typed ${String(msg.text).length} chars`,
        });
        if (!(await this.typeDirect(udid, String(msg.text)))) await backend.typeText(udid, String(msg.text));
      } else if (msg.type === 'key') {
        this.manager.coordinator.recordHumanStep({
          kind: 'key',
          summary: `Pressed key ${msg.key}`,
        });
        if (!(await this.keyDirect(udid, String(msg.key)))) await backend.pressKey(udid, String(msg.key));
      } else if (msg.type === 'hinge') {
        // A slider being dragged: each move goes on at once, in order (its release comes as a fold action).
        if (!(await this.fold(udid, Number(msg.degrees), true))) throw new Error('This simulator does not fold, or its input helper is not available.');
      } else if (msg.type === 'button') {
        const button = String(msg.button) as HardwareButton;
        this.manager.coordinator.recordHumanStep({
          kind: 'button',
          summary: `Pressed ${button} button`,
        });
        if (!(await this.buttonDirect(udid, button))) await backend.pressButton(udid, button);
      }
      ws.send(JSON.stringify({ type: 'ack', seq: msg.seq, ok: true, clientTs: msg.clientTs }));
    } catch (err: any) {
      ws.send(
        JSON.stringify({
          type: 'ack',
          seq: msg.seq,
          ok: false,
          clientTs: msg.clientTs,
          error: String(err?.message || err),
        }),
      );
    }
  }

  /**
   * Turns the active simulator's device to `to` through the in-simulator helper, starting it if no pane has.
   * With waitForScreen, resolves once the app on screen follows (or after ROTATE_WAIT_MS when it does not
   * support that orientation) to the orientation it ends up in; otherwise right away. Resolves to null when
   * the helper is not available and the caller should use the driver.
   */
  async rotate(udid: string, to: UIKitOrientation, waitForScreen = true): Promise<Orientation | null> {
    if (this.manager.getActiveUdid() !== udid) return null;
    this.ensureSimInput();
    const session = this.simInput?.udid === udid ? this.simInput : null;
    if (!session) return null;
    session.orientDevice(to);
    const wanted = toPortraitOrLandscape(to);
    const onScreen = () => (session.interfaceOrientation === null ? null : toPortraitOrLandscape(session.interfaceOrientation));
    const deadline = Date.now() + ROTATE_WAIT_MS;
    while (waitForScreen && Date.now() < deadline && onScreen() !== wanted && this.simInput === session) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return onScreen() ?? wanted;
  }

  /**
   * The in-simulator helper for `udid` once the service it needs is ready, starting the helper if no pane has
   * (it then opens its own input session, which takes a moment). Null when it is not available, in which case
   * the caller uses the driver.
   */
  private async helperFor(udid: string, need: 'touchscreen' | 'keyboard' | 'buttons'): Promise<SimInputSession | null> {
    if (this.manager.getActiveUdid() !== udid) return null;
    this.ensureSimInput();
    const driverCanSend = this.manager.getBackend().capabilities.interactiveInput;
    const deadline = Date.now() + (driverCanSend ? HELPER_READY_MS : HELPER_READY_NO_FALLBACK_MS);
    for (;;) {
      const session = this.simInput?.udid === udid ? this.simInput : null;
      if (!session) return null;
      const ready = need === 'touchscreen' ? session.touchscreenReady : need === 'keyboard' ? session.keyboardReady : session.buttonsReady;
      if (ready) return session;
      if (Date.now() >= deadline) return null;
      await sleep(50);
    }
  }

  // Input through the in-simulator helper. Each returns false when the helper cannot do it, so the caller uses
  // the driver; coordinates are points in the app's upright screen, like the driver's.

  async tapDirect(udid: string, x: number, y: number): Promise<boolean> {
    const session = await this.helperFor(udid, 'touchscreen');
    const device = this.manager.getActiveDevice();
    if (!session || !device) return false;
    const route = directRoute(session, device);
    sendDirect(route, 'down', x, y, false);
    await sleep(60);
    sendDirect(route, 'up', x, y);
    return true;
  }

  async swipeDirect(udid: string, fromX: number, fromY: number, toX: number, toY: number, durationMs: number): Promise<boolean> {
    const session = await this.helperFor(udid, 'touchscreen');
    const device = this.manager.getActiveDevice();
    if (!session || !device) return false;
    const route = directRoute(session, device);
    const steps = Math.max(2, Math.round(durationMs / 16));
    sendDirect(route, 'down', fromX, fromY);
    for (let i = 1; i <= steps; i++) {
      await sleep(durationMs / steps);
      sendDirect(route, 'move', fromX + ((toX - fromX) * i) / steps, fromY + ((toY - fromY) * i) / steps);
    }
    sendDirect(route, 'up', toX, toY);
    return true;
  }

  /**
   * Two fingers moving apart (scale above 1, zooming in) or together (below 1) around (x, y), turning by angle
   * degrees clockwise on the way. Only the helper can deliver two fingers; false when it is not available.
   */
  async pinchDirect(udid: string, x: number, y: number, scale: number, angle: number, durationMs: number): Promise<boolean> {
    const session = await this.helperFor(udid, 'touchscreen');
    const device = this.manager.getActiveDevice();
    if (!session || !device) return false;
    const route = directRoute(session, device);
    // Finger distance from the center: the larger of the two ends is a third of the screen's short side.
    const reach = Math.min(route.width, route.height) / 3;
    const startRadius = scale >= 1 ? reach / scale : reach;
    const endRadius = startRadius * scale;
    const fingersAt = (t: number): [Point, Point] => {
      const r = startRadius + (endRadius - startRadius) * t;
      const a = ((angle * t) * Math.PI) / 180;
      const dx = r * Math.cos(a);
      const dy = r * Math.sin(a);
      return [{ x: x - dx, y: y - dy }, { x: x + dx, y: y + dy }];
    };
    const steps = Math.max(2, Math.round(durationMs / 16));
    sendDirectPair(route, 'down', ...fingersAt(0));
    for (let i = 1; i <= steps; i++) {
      await sleep(durationMs / steps);
      sendDirectPair(route, 'move', ...fingersAt(i / steps));
    }
    sendDirectPair(route, 'up', ...fingersAt(1));
    return true;
  }

  /**
   * Types text: as key presses when the US keyboard layout covers all of it, so apps see real keys; otherwise
   * as Unicode text (any script, emoji), with a Return key press for each line break.
   */
  async typeDirect(udid: string, text: string): Promise<boolean> {
    const session = await this.helperFor(udid, 'keyboard');
    if (!session) return false;
    const strokes = textToKeyStrokes(text);
    if (!strokes) {
      let events = 0;
      text.replace(/\r\n?/g, '\n').split('\n').forEach((line, index) => {
        if (index > 0) {
          session.key(40, true);  // Return
          session.key(40, false);
          events += 2;
        }
        for (const piece of splitUtf8(line, 200)) {
          session.text(piece);
          events++;
        }
      });
      await sleep(events * KEY_GAP_MS + 30);
      return true;
    }
    let events = 0;
    for (const stroke of strokes) {
      if (stroke.shift) session.key(LEFT_SHIFT, true);
      session.key(stroke.usage, true);
      session.key(stroke.usage, false);
      if (stroke.shift) session.key(LEFT_SHIFT, false);
      events += stroke.shift ? 4 : 2;
    }
    await sleep(events * KEY_GAP_MS + 30);  // so a step after this one sees the text
    return true;
  }

  async keyDirect(udid: string, key: string): Promise<boolean> {
    let usage: number;
    try {
      usage = resolveHidKey(key);
    } catch {
      return false;  // the driver reports unsupported keys
    }
    const session = await this.helperFor(udid, 'keyboard');
    if (!session) return false;
    session.key(usage, true);
    session.key(usage, false);
    await sleep(2 * KEY_GAP_MS + 30);
    return true;
  }

  async buttonDirect(udid: string, button: HardwareButton): Promise<boolean> {
    if (button !== 'home' && button !== 'lock' && button !== 'siri') return false;
    const session = await this.helperFor(udid, 'buttons');
    if (!session) return false;
    const holdMs = button === 'siri' ? 1000 : 50;  // Siri answers a held press, as on a device
    session.pressButton(button, holdMs);
    await sleep(holdMs + 30);
    if (session.foldReady) this.watchScreens(udid, 3000);  // sleeping and waking light and darken a foldable's screens
    return true;
  }

  /**
   * Turns on the simulator's app accessibility setting through the in-simulator helper, starting it if no pane has,
   * so apps load what the element-tree reader queries. Resolves to whether the setting is on; false when the helper
   * is not available.
   */
  async enableAppAccessibility(udid: string): Promise<boolean> {
    if (this.manager.getActiveUdid() !== udid) return false;
    this.ensureSimInput();
    const session = this.simInput?.udid === udid ? this.simInput : null;
    if (!session) return false;
    const settingOn = () => session.appAccessibility;  // updated by the helper's reply
    if (settingOn()) return true;
    session.enableAppAccessibility();
    const deadline = Date.now() + HELPER_READY_MS;
    while (settingOn() === null && this.simInput === session && Date.now() < deadline) await sleep(25);
    return settingOn() === true;
  }

  /**
   * The orientation of the app on screen, as the in-simulator helper reports it (starting the helper if no pane has,
   * and waiting briefly for its first report). Null when the helper is not available.
   */
  async interfaceOrientation(udid: string): Promise<UIKitOrientation | null> {
    if (this.manager.getActiveUdid() !== udid) return null;
    this.ensureSimInput();
    const deadline = Date.now() + HELPER_READY_MS;
    for (;;) {
      const session = this.simInput?.udid === udid ? this.simInput : null;
      if (!session) return null;
      if (session.interfaceOrientation !== null || Date.now() >= deadline) return session.interfaceOrientation;
      await sleep(25);
    }
  }

  /** The simulated device's orientation as the helper last reported it, or null without a report. */
  deviceOrientation(udid: string): UIKitOrientation | null {
    return this.simInput?.udid === udid ? this.simInput.deviceOrientation : null;
  }

  /** Keeps the in-simulator input helper running for the active booted simulator while panes are connected. */
  private ensureSimInput(): void {
    this.lastHelperUse = Date.now();
    this.scheduleIdleStop();
    const device = this.manager.getActiveDevice();
    if (!device || device.state !== 'Booted') return;
    if (this.simInput?.udid === device.udid) return;
    this.stopSimInput();
    const udid = device.udid;
    this.options.claims?.claim(udid);  // another copy of the plugin driving it stops its helper
    const startedAt = Date.now();
    let session: SimInputSession | null = null;
    session = this.manager.startSimInput({
      onExit: () => {
        if (this.simInput !== session) return;  // stopped on purpose
        this.simInput = null;  // input falls back to AXe until it is back
        this.inputRestart.stopped(Date.now() - startedAt);
      },
      onOrientation: (device, screen) => {
        if (this.simInput !== session) return;
        if (screen) this.manager.setLiveOrientation(udid, screen);
        this.reportOrientation(udid, device, screen);
      },
      onHinge: (degrees) => {
        if (this.simInput !== session) return;
        const asked = this.hingeAsked.get(udid);
        if (asked && Date.now() < asked.until) return;  // this server's own move: its readings trail it
        this.noteHinge(udid, degrees);
        this.watchScreens(udid, 2000);  // a hinge moved by another tool may light the other screen
      },
    });
    this.simInput = session;
    this.watchScreens(udid, 5000);  // the helper reports a hinge within a second or two of starting
  }

  /** Records a hinge angle and tells the panes: each move as a hinge message, a new position as a state change. */
  private noteHinge(udid: string, degrees: number): void {
    const before = this.manager.foldState(udid)?.position;
    if (!this.manager.setFoldHinge(udid, degrees)) return;
    this.broadcastJson({ type: 'hinge', udid, degrees });
    if (this.manager.foldState(udid)?.position !== before) this.publishState();
  }

  /**
   * Re-reads which of a foldable's screens is in use and makes touches go to it; once the screens are known, streams
   * both (see videos), and when the screen in use changed, tells the panes. Concurrent callers share one read, and a
   * read begun under SCREEN_READ_GAP_MS ago stands for a new one.
   */
  private checkScreens(udid: string): Promise<void> {
    if (this.screenCheck) return this.screenCheck;
    if (this.lastScreenRead.udid === udid && Date.now() - this.lastScreenRead.at < SCREEN_READ_GAP_MS) return Promise.resolve();
    this.lastScreenRead = { udid, at: Date.now() };
    this.screenCheck = (async () => {
      try {
        const changed = await this.manager.refreshFoldScreens(udid);
        const session = this.simInput?.udid === udid ? this.simInput : null;
        if (!session || this.manager.getActiveUdid() !== udid) return;
        const screen = this.manager.foldScreen(udid);
        session.useScreen(screen);
        if (this.clients.size > 0) this.ensureFrameStream();  // a foldable's screens just read: stream both
        if (!changed) return;
        // Closed, the phone is held upright: without that the app keeps the inner screen's landscape on the cover
        // (the simulator has no accelerometer to turn it).
        if (screen === 'cover') session.orientDevice(1);
        if (this.videos.size > 0) this.followScreenInUse(udid);
        else this.restartFrameStream();  // screenshots come from the screen in use
        this.reportOrientation(udid, session.deviceOrientation, session.interfaceOrientation);
        this.publishState();
      } catch {
      } finally {
        this.screenCheck = null;
      }
    })();
    return this.screenCheck;
  }

  /**
   * While the helper runs for a foldable, re-reads its screen in use every few seconds (sleep, wake and other tools
   * can switch it), and quickly for `fastMs` after something that may switch it.
   */
  private watchScreens(udid: string, fastMs = 0): void {
    this.screenFastUntil = Math.max(this.screenFastUntil, Date.now() + fastMs);
    if (this.screenWatch && this.screenWatchUdid === udid) return;
    this.stopScreenWatch();
    this.screenWatchUdid = udid;
    let lastCheck = 0;
    this.screenWatch = setInterval(() => {
      const session = this.simInput?.udid === udid ? this.simInput : null;
      if (!session) return this.stopScreenWatch();
      const now = Date.now();
      const every = this.videoOfBothScreens(udid) ? SCREEN_IDLE_CHECK_MS : SCREEN_CHECK_MS;
      if (!session.foldReady || (now >= this.screenFastUntil && now - lastCheck < every)) return;
      lastCheck = now;
      void this.checkScreens(udid);
    }, SCREEN_FAST_MS);
    this.screenWatch.unref?.();
  }

  /** Whether both of a foldable's screens are streaming, so a screen not in use is seen when it draws. */
  private videoOfBothScreens(udid: string): boolean {
    let screens = 0;
    for (const stream of this.videos.values()) if (stream.udid === udid && stream.screen) screens++;
    return screens >= 2;
  }

  /**
   * A foldable's screen drew a new picture (a frame of its own, not a keyframe asked for). A screen not in use that
   * draws may have become the one in use (the device woke on it, or was folded outside the plugin), so the screens are
   * read again, at most every SCREEN_DRAWN_CHECK_MS.
   */
  private screenDrew(udid: string, screen: FoldScreen): void {
    if (screen === this.manager.foldScreen(udid)) return;
    const now = Date.now();
    if (now - this.drawnCheckAt < SCREEN_DRAWN_CHECK_MS) return;
    this.drawnCheckAt = now;
    void this.checkScreens(udid);
  }

  private stopScreenWatch(): void {
    if (this.screenWatch) clearInterval(this.screenWatch);
    this.screenWatch = null;
    this.screenWatchUdid = null;
  }

  /**
   * After a hinge move that takes `moveMs`, re-reads a foldable's screens until SpringBoard is on `wanted`, or has
   * settled on the other screen (it is not moving), or a few seconds pass, or `stillWanted` says a newer request took
   * over.
   */
  private async waitForSwitch(udid: string, wanted: FoldScreen, moveMs: number, stillWanted: () => boolean): Promise<void> {
    const stopped = Date.now() + moveMs + SETTLE_GRACE_MS;
    const deadline = Date.now() + moveMs + FOLD_WAIT_MS;
    // Two reads in a row, both begun after the hinge stopped, that find the screens settled on the other one.
    const settledReads = new Set<number>();
    while (Date.now() < deadline && stillWanted()) {
      await sleep(SCREEN_FAST_MS);
      await this.checkScreens(udid);
      if (this.manager.foldScreen(udid) === wanted) return;
      const settledAt = this.manager.foldSettledAt(udid);
      if (settledAt === null || settledAt < stopped) settledReads.clear();
      else settledReads.add(settledAt);
      if (settledReads.size >= 2) return;
    }
  }

  /**
   * Re-reads the screen in use until it is `wanted`, `ms` pass, or `stillWanted` says a newer request took over. With
   * none wanted, until SpringBoard has settled after a hinge move that takes `moveMs`: two reads in a row, both begun
   * after the hinge stopped, that find one screen lit, the same one.
   */
  private async waitForScreen(
    udid: string, wanted: FoldScreen | null, ms: number, stillWanted: () => boolean = () => true, moveMs = 0,
  ): Promise<void> {
    const deadline = Date.now() + ms;
    const stopped = Date.now() + moveMs + SETTLE_GRACE_MS;
    let last: FoldScreen | null = null;
    let held = 0;
    while (Date.now() < deadline && stillWanted()) {
      await sleep(SCREEN_FAST_MS);
      await this.checkScreens(udid);
      const now = this.manager.foldScreen(udid);
      if (wanted) {
        if (now === wanted) return;
        continue;
      }
      const settledAt = this.manager.foldSettledAt(udid);
      const settled = settledAt !== null && settledAt >= stopped;
      held = !settled ? 0 : now === last ? held + 1 : 1;
      last = now;
      if (held >= 2) return;
    }
  }

  /**
   * Tells the panes how the device and the app on screen are turned. A foldable is held by its screen in use: the inner
   * screen the way the system turns it (a quarter on the iPhone Duo, so it is landscape with the hinge upright), the
   * cover upright unless the device was turned. It reports no device orientation of its own, and while the hinge
   * moves the app's orientation passes through the other screen's, so neither stands in for it.
   */
  private reportOrientation(udid: string, device: UIKitOrientation | null, screen: UIKitOrientation | null): void {
    const fold = this.manager.foldState(udid);
    const held = !fold ? device : fold.screen === 'inner' ? (this.manager.innerScreenTurn(udid) ?? 4) : (device ?? 1);
    // A foldable's report names the screen it describes: the pane may still be drawing the other one.
    this.lastOrientation = { udid, device: held, screen, ...(fold ? { fold: fold.screen } : {}) };
    this.broadcastJson({ type: 'orientation', ...this.lastOrientation });
  }

  /** The video streams the active simulator needs: one per screen of a foldable whose screens are known, else one. */
  private videoScreensFor(udid: string): (FoldScreen | undefined)[] {
    return this.manager.foldState(udid) ? ['cover', 'inner'] : [undefined];
  }

  /** Whether a viewer gets a stream: all of them if it draws both of a foldable's screens, else the screen in use's. */
  private viewerGets(state: ClientState, stream: VideoStream): boolean {
    return !stream.screen || state.bothScreens || stream.screen === this.manager.foldScreen(stream.udid);
  }

  /**
   * The screen in use changed: viewers that draw only that screen switch to its stream, with its format and from its
   * next keyframe.
   */
  private followScreenInUse(udid: string): void {
    const stream = this.videos.get(this.manager.foldScreen(udid));
    if (!stream || stream.udid !== udid) return;
    let asked = false;
    for (const [ws, state] of this.clientState) {
      if (state.bothScreens || !state.h264 || ws.readyState !== 1) continue;
      if (stream.config) ws.send(JSON.stringify({ type: 'video_config', ...stream.config }));
      state.keyed.delete(videoKey(stream.screen));
      asked = true;
    }
    if (asked) stream.handle.requestKeyframe();
  }

  /**
   * The share of the screen's size to encode at: the smallest of ENCODE_SCALES that covers every pane's drawing (a
   * pane that has not said how large it draws within VIEW_SCALE_GRACE_MS gets the full size). Encoding the Duo's inner screen at full size takes
   * about 10 ms a frame, which caps it near 65 fps, and both screens at once while it folds near 56-65; at half size
   * it takes 3.3 ms, and both reach 110-120 fps.
   */
  private encodeScale(): number {
    let needed = 0;
    const now = Date.now();
    for (const state of this.clientState.values()) {
      const silent = now - state.connectedAt < VIEW_SCALE_GRACE_MS ? 0 : 1;  // not heard yet: just connected, or older
      needed = Math.max(needed, state.viewScale ?? silent);
    }
    return ENCODE_SCALES.find((scale) => scale >= needed) ?? 1;
  }

  /** Moves the running video streams to the scale the panes need now (see encodeScale). */
  private applyEncodeScale(): void {
    if (this.clientState.size === 0) return;
    const scale = this.encodeScale();
    for (const stream of this.videos.values()) {
      if (stream.scale === scale) continue;
      stream.scale = scale;
      stream.handle.setScale?.(scale);
    }
  }

  /** Restarts the picture streams (image frames, which come from the screen in use), keeping the input helper. */
  private restartFrameStream(): void {
    this.stopFrameStream();
    this.videoFailedUdid = null;
    if (this.clients.size > 0) this.ensureFrameStream();
  }

  /**
   * Folds the active foldable to `degrees` (0 closed, 180 open) through the in-simulator helper and resolves to its
   * state once the screen to expect is in use (or after a few seconds); null when the simulator does not fold or the
   * helper is not available. `quick` (a slider being dragged) only moves the hinge.
   */
  async fold(udid: string, degrees: number, quick = false): Promise<FoldState | null> {
    const session = await this.helperFor(udid, 'touchscreen');
    if (!session || !session.foldReady) return null;
    const request = (this.foldRequests.get(udid) ?? 0) + 1;
    this.foldRequests.set(udid, request);
    // A newer request (the slider dragged on) takes over: this one stops waiting and nudging.
    const current = () => this.foldRequests.get(udid) === request && this.simInput === session;
    const target = Math.round(Math.max(0, Math.min(180, degrees)));
    const move = (to: number, ms: number) => {
      if (!current()) return;
      this.hingeAsked.set(udid, { degrees: to, until: Date.now() + ms + HINGE_SETTLE_MS });
      session.setHinge(to, ms);
    };
    // Where the hinge is, as far as this server moved it: a slider released at the angle it was dragged to.
    const from = this.hingeAsked.get(udid)?.degrees;
    // About a second after the hinge stops, SpringBoard moves to the other screen when the move calls for it:
    // expect the inner screen from 100 degrees and the cover up to 80 (between them it stays where it is).
    const wanted: FoldScreen | null = target >= 100 ? 'inner' : target <= 80 ? 'cover' : null;
    this.noteHinge(udid, target);
    // A slider released where it was dragged takes one more short step; a press of a fold button sweeps.
    const released = !quick && from !== undefined && Math.abs(from - target) < 10;
    const sweepMs = quick ? QUICK_MOVE_MS : released ? 120 : FOLD_SWEEP_MS;
    move(target, sweepMs);
    // A dragged slider's moves need no reads: SpringBoard picks a screen only once the hinge rests, and the release
    // comes as a fold that waits for it.
    if (quick) return this.manager.foldState(udid);
    // SpringBoard picks the screen about a second after the hinge stops, a released slider's included (both screens
    // stay lit until then). Folding further before it has picked would replay its change of screen.
    if (!wanted) await this.waitForScreen(udid, null, sweepMs + FOLD_WAIT_MS, current, sweepMs);
    else await this.waitForSwitch(udid, wanted, sweepMs, current);
    if (wanted && this.manager.foldScreen(udid) !== wanted && current()) {
      // SpringBoard follows a fold all the way (shut, or flat open) more reliably, and failing that picks the screen
      // again when the device wakes (which leaves it at the lock screen). Then the hinge goes back to the angle asked for.
      const end = wanted === 'inner' ? 180 : 0;
      if (target !== end) {
        move(end, NUDGE_MS);
        await this.waitForSwitch(udid, wanted, NUDGE_MS, current);
      }
      if (this.manager.foldScreen(udid) !== wanted && current() && (await this.buttonDirect(udid, 'lock'))) {
        await sleep(WAKE_AFTER_SLEEP_MS);
        await this.buttonDirect(udid, 'lock');  // once asleep, the device is always woken again
        await this.waitForScreen(udid, wanted, WAKE_SWITCH_MS, current);
      }
      if (target !== end && current()) {
        move(target, NUDGE_MS);
        await sleep(NUDGE_MS);
      }
    }
    // Read quickly for a while only when the fold ended without SpringBoard settling on the screen to expect.
    const settled = wanted ? this.manager.foldScreen(udid) === wanted : this.manager.foldSettledAt(udid) !== null;
    this.watchScreens(udid, settled ? 0 : 3000);
    return this.manager.foldState(udid);
  }

  /**
   * With no pane open, stops the input helper once no tool has used it for a while: it would otherwise run, and read
   * a foldable's screens every few seconds, until a pane opened and closed again. The next tool that needs it starts it.
   */
  private scheduleIdleStop(delay = this.options.idleHelperMs ?? IDLE_HELPER_MS): void {
    if (this.helperIdle || this.clients.size > 0) return;
    this.helperIdle = setTimeout(() => {
      this.helperIdle = null;
      if (this.clients.size > 0 || !this.simInput) return;
      const idleFor = Date.now() - this.lastHelperUse;
      const limit = this.options.idleHelperMs ?? IDLE_HELPER_MS;
      if (idleFor >= limit) this.stopSimInput();
      else this.scheduleIdleStop(limit - idleFor);
    }, delay);
    this.helperIdle.unref?.();
  }

  private stopSimInput(): void {
    const session = this.simInput;
    this.simInput = null;
    this.stopScreenWatch();
    if (session) this.options.claims?.release(session.udid);
    session?.stop();
  }

  private deviceKey(): string {
    const device = this.manager.getActiveDevice();
    return device ? `${device.udid}:${device.state}` : 'none';
  }

  private startDeviceWatch(): void {
    if (this.deviceWatch) return;
    this.lastDeviceKey = this.deviceKey();
    const following = this.folderWatch.start();
    this.deviceWatch = setInterval(() => void this.checkActiveDevice(), following ? DEVICE_CHECK_MS : DEVICE_POLL_MS);
  }

  private stopDeviceWatch(): void {
    if (this.deviceWatch) clearInterval(this.deviceWatch);
    this.deviceWatch = null;
    this.folderWatch.stop();
  }

  /** Whether the device list is kept current while panes are open, so a pane's request for the state need not list. */
  followsDevices(): boolean {
    return this.deviceWatch !== null;
  }

  /** Lists the simulators again; a change while a listing runs gets a listing of its own after it. */
  private async checkActiveDevice(): Promise<void> {
    if (this.deviceWatchBusy) {
      this.deviceWatchAgain = true;
      return;
    }
    this.deviceWatchBusy = true;
    try {
      await this.manager.refreshDevices();
    } catch {
      return;
    } finally {
      this.deviceWatchBusy = false;
      if (this.deviceWatchAgain) {
        this.deviceWatchAgain = false;
        void this.checkActiveDevice();
      }
    }
    const key = this.deviceKey();
    if (key === this.lastDeviceKey) return;
    this.restartStream();  // stops streams for a device that went away, starts them for one that booted
    this.publishState();
  }

  /** Video only when every viewer can decode H.264; one viewer without it moves everyone to image frames. */
  private wantsVideo(udid: string): boolean {
    if (this.clientState.size === 0 || this.videoFailedUdid === udid) return false;
    for (const state of this.clientState.values()) {
      if (!state.h264) return false;
    }
    return true;
  }

  private ensureFrameStream(): void {
    const device = this.manager.getActiveDevice();
    if (!device || device.state !== 'Booted') return;
    if (!this.wantsVideo(device.udid)) {
      if (this.frameHandle) return;
      this.stopFrameStream();
      this.startImageStream(device.udid);
      return;
    }
    // Whether it folds decides the streams (one per screen of a foldable). Its screens are read once before its
    // video starts, so a foldable does not start as one stream of its cover, dark while it is open, then restart as
    // two. A simulator whose screens cannot be read streams its one screen.
    if (this.screensRead !== device.udid && !this.manager.foldState(device.udid)) {
      this.screensRead = device.udid;
      const udid = device.udid;
      void Promise.resolve()
        .then(() => this.manager.refreshFoldScreens(udid))
        .catch(() => false)
        .then(() => {
          if (this.manager.getActiveUdid() === udid && this.clients.size > 0) this.ensureFrameStream();
        });
      return;
    }
    const screens = this.videoScreensFor(device.udid);
    const running = screens.every((screen) => this.videos.get(videoKey(screen))?.udid === device.udid);
    if (running && this.videos.size === screens.length) return;
    this.stopFrameStream();
    if (this.startVideoStreams(device.udid, screens)) return;
    this.startImageStream(device.udid);
  }

  /** Starts a video stream per screen; on any failure none runs (the caller falls back to image frames). */
  private startVideoStreams(udid: string, screens: (FoldScreen | undefined)[]): boolean {
    for (const screen of screens) {
      const key = videoKey(screen);
      for (const state of this.clientState.values()) state.keyed.delete(key);
      const scale = this.encodeScale();
      const startedAt = Date.now();
      const stream: VideoStream = { handle: null as unknown as VideoStreamHandle, udid, ...(screen ? { screen } : {}), scale, config: null };
      const live = () => this.videos.get(key) === stream && this.manager.getActiveUdid() === udid;
      const handle = this.manager.startVideoStream({
        onConfig: (config) => {
          if (!live()) return;
          stream.config = { ...config, udid, ...(screen ? { screen } : {}) };
          const text = JSON.stringify({ type: 'video_config', ...stream.config });
          for (const [ws, state] of this.clientState) {
            if (ws.readyState === 1 && this.viewerGets(state, stream)) ws.send(text);
          }
        },
        onChunk: (chunk) => {
          if (!live()) return;
          if (screen && !chunk.key) this.screenDrew(udid, screen);
          this.sendVideoChunk(stream, chunk);
        },
        onError: (err) => {
          if (this.videos.get(key) !== stream) return;  // stopped on purpose
          this.stopFrameStream();
          this.videoFailedUdid = udid;
          this.broadcastJson({ type: 'stream_error', udid, message: `${err.message}; switching to image frames.` });
          if (this.clients.size > 0) this.ensureFrameStream();
          this.videoRestart.stopped(Date.now() - startedAt);  // and back to video in a while
        },
      }, screen, scale);
      if (!handle) {
        // Not available here (helper not built, demo mode): stay on image frames instead of retrying per viewer.
        this.stopFrameStream();
        this.videoFailedUdid = udid;
        return false;
      }
      stream.handle = handle;
      this.videos.set(key, stream);
    }
    return true;
  }

  private sendVideoChunk(stream: VideoStream, chunk: VideoChunk): void {
    const udidBytes = Buffer.from(stream.udid, 'utf8');
    const head = 2 + udidBytes.length;
    const packet = Buffer.allocUnsafe(head + 9 + chunk.data.length);
    packet[0] = VIDEO_TAG;
    packet[1] = udidBytes.length;
    udidBytes.copy(packet, 2);
    packet[head] = (chunk.key ? VIDEO_KEY_FLAG : 0) | (stream.screen ? VIDEO_SCREEN_FLAG[stream.screen] : 0);
    packet.writeBigUInt64BE(BigInt(chunk.timestampUs), head + 1);
    chunk.data.copy(packet, head + 9);

    const key = videoKey(stream.screen);
    for (const [ws, state] of this.clientState) {
      if (ws.readyState !== 1 || !this.viewerGets(state, stream) || state.backedUp.has(key)) continue;
      if (!state.keyed.has(key) && !chunk.key) continue;
      if (ws.bufferedAmount >= MAX_BUFFERED_BYTES) {
        // A delta frame cannot be skipped on its own: the stream pauses for this viewer until it has drained, then
        // starts again from one keyframe (asking for one per frame meanwhile would only make more to drop).
        state.keyed.delete(key);
        state.backedUp.add(key);
        this.watchDrain(ws, state);
        continue;
      }
      ws.send(packet, { binary: true });
      if (chunk.key) state.keyed.add(key);
    }
  }

  /** Once a backed-up viewer has drained, asks each of its paused streams for one keyframe to resume from. */
  private watchDrain(ws: WebSocket, state: ClientState): void {
    if (state.drainWatch) return;
    state.drainWatch = setInterval(() => {
      if (ws.readyState === 1 && ws.bufferedAmount > DRAINED_BYTES) return;
      if (state.drainWatch) clearInterval(state.drainWatch);
      state.drainWatch = null;
      if (ws.readyState !== 1) return;
      for (const key of state.backedUp) this.videos.get(key)?.handle.requestKeyframe();
      state.backedUp.clear();
    }, DRAIN_CHECK_MS);
    state.drainWatch.unref?.();
  }

  private startImageStream(streamUdid: string): void {
    const udidBytes = Buffer.from(streamUdid, 'utf8');
    this.frameHandle = this.manager.startFrameStream(
      (frame) => {
        if (this.manager.getActiveUdid() !== streamUdid) return;
        const tag = MIME_TAG[frame.mimeType] ?? 1;
        // Binary wire format: [1B mimeTag][1B udidLen][udid UTF-8][image bytes]
        const packet = Buffer.allocUnsafe(2 + udidBytes.length + frame.data.length);
        packet[0] = tag;
        packet[1] = udidBytes.length;
        udidBytes.copy(packet, 2);
        frame.data.copy(packet, 2 + udidBytes.length);

        // Skip a viewer that has not drained earlier frames: dropping keeps the picture current,
        // queueing more would only add lag.
        for (const ws of this.clients) {
          if (ws.readyState === 1 && ws.bufferedAmount < MAX_BUFFERED_BYTES) {
            ws.send(packet, { binary: true });
          }
        }
      },
      (err) => {
        this.broadcastJson({ type: 'stream_error', udid: streamUdid, message: err.message });
      },
    );
  }

  private stopFrameStream(): void {
    if (this.frameHandle) {
      this.frameHandle.stop();
      this.frameHandle = null;
    }
    const streams = [...this.videos.values()];
    this.videos.clear();
    for (const stream of streams) stream.handle.stop();
  }

  close(): void {
    if (this.helperIdle) clearTimeout(this.helperIdle);
    this.helperIdle = null;
    if (this.lingerTimer) clearTimeout(this.lingerTimer);
    this.lingerTimer = null;
    this.options.claims?.close();
    this.videoRestart.cancel();
    this.inputRestart.cancel();
    this.stopDeviceWatch();
    this.stopFrameStream();
    this.stopSimInput();
    if (this.logFlush) clearTimeout(this.logFlush);
    this.logFlush = null;
    this.pendingLogs = null;
    for (const ws of this.clients) {
      try { ws.close(); } catch {}
    }
    this.clients.clear();
    this.clientState.clear();
    try { this.wss.close(); } catch {}
    try { this.server.close(); } catch {}
  }
}
