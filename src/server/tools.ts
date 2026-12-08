import fs from 'node:fs';
import { getUiCapability, RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { findAxNodeByQuery, formatAxTree, hitTestAxNode } from '../shared/ax-format.js';
import { isLandscape, isUIKitOrientation, toPortraitOrLandscape, type UIKitOrientation } from '../shared/orientation.js';
import type {
  Appearance,
  DeviceInfo,
  FoldPosition,
  FoldState,
  HardwareButton,
  Orientation,
  PrivateAppSnapshot,
  PublicAppSnapshot,
  StatusBarOptions,
} from '../shared/types.js';
import type { BackendManager } from '../driver/manager.js';
import type { PluginStore } from './store.js';
import type { AppState, SimulatorWsHub } from './ws-hub.js';

/** A foldable's positions as tool replies and recorded steps name them. */
const FOLD_WORDS: Record<FoldPosition, string> = { closed: 'closed', half_open: 'half open', open: 'open' };

/**
 * The hinge angle for a fold request: a position (half open at `angle`, 130 degrees unless given), or with no
 * position, `angle` itself (0 to 180).
 */
export function foldDegrees(state: unknown, angle: unknown): number | null {
  if (state === 'closed') return 0;
  if (state === 'open') return 180;
  if (state !== 'half_open' && state !== undefined) return null;
  if (angle === undefined || angle === null || angle === '') return state === 'half_open' ? 130 : null;
  const degrees = Number(angle);
  if (!Number.isFinite(degrees)) return null;
  return state === 'half_open' ? (degrees > 0 && degrees < 180 ? degrees : null) : degrees >= 0 && degrees <= 180 ? degrees : null;
}

/** A fold's result as a sentence: position, hinge angle and the screen in use. */
function describeFold(name: string, fold: FoldState): string {
  const angle = fold.position === 'half_open' ? ` (hinge at ${Math.round(fold.hinge)} degrees)` : '';
  return `${name} is ${FOLD_WORDS[fold.position]}${angle}, with its ${fold.screen} screen in use.`;
}

export const APP_URI = 'ui://ios-simulator/app.html';
export const STATE_URI = 'sim://state';
export const LOGS_URI = 'sim://logs/recent.txt';

export interface ServerDeps {
  manager: BackendManager;
  store: PluginStore;
  hub: SimulatorWsHub;
  htmlPath: string;
  /** From dist/build-info.json; 'dev' when running from sources. */
  build?: { version: string; buildId: string };
}

const MODEL_TOOLS = [
  {
    name: 'sim_device',
    title: 'iOS Simulator',
    description:
      'Open the iOS Simulator side pane and manage simulator lifecycle, apps, deep links, appearance, status bar, GPS location, or recent manual user steps. Call with action="open" (or {}) first to see logical screenPoints dimensions.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'open',
            'list',
            'boot',
            'shutdown',
            'install',
            'launch',
            'terminate',
            'open_url',
            'appearance',
            'status_bar',
            'location',
            'recent_user_actions',
          ],
          description: 'Operation to perform (defaults to "open").',
        },
        udid: { type: 'string', description: 'Optional single simulator UDID; defaults to active/booted device.' },
        appPath: { type: 'string', description: 'Path to .app bundle (for action="install").' },
        bundleId: { type: 'string', description: 'App bundle ID (for launch/terminate).' },
        url: { type: 'string', description: 'URL or deep link (for action="open_url").' },
        appearance: { type: 'string', enum: ['light', 'dark'], description: 'For action="appearance".' },
        statusBar: {
          type: 'object',
          description: 'For action="status_bar": { time, batteryLevel, wifiBars, clear }.',
        },
        lat: { type: 'number', description: 'Latitude (for action="location").' },
        lon: { type: 'number', description: 'Longitude (for action="location").' },
      },
    },
    _meta: {
      ui: { resourceUri: APP_URI },
      'com.google.antigravity/ui': {
        entrypoints: [{ type: 'aux_pane', title: 'iOS Simulator' }],
      },
    },
  },
  {
    name: 'sim_inspect',
    title: 'Inspect Simulator UI Tree',
    description:
      'Inspect the iOS Simulator accessibility hierarchy in a compact text format with logical device point frames (x,y,w,h). Prefer this before taking screenshots.',
    inputSchema: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: ['tree', 'marker', 'point'],
          description: 'Inspection mode (default "tree").',
        },
        marker: { type: 'string', description: 'Filter substring for mode="marker".' },
        x: { type: 'number', description: 'Logical X point for mode="point".' },
        y: { type: 'number', description: 'Logical Y point for mode="point".' },
        maxDepth: { type: 'number', description: 'Max tree depth (default 12, 0 for root only).' },
        maxChars: { type: 'number', description: 'Max output chars (default 12000).' },
        udid: { type: 'string' },
      },
    },
  },
  {
    name: 'sim_interact',
    title: 'Interact with Simulator',
    description:
      'Send taps, swipes, two-finger pinches, text input, keys, hardware buttons (home, lock, siri), rotation, or folding (a foldable such as the iPhone Duo: closed, half open or open) to an iOS Simulator using logical device points (pt) or accessibility label/identifier. A pinch moves two fingers apart (scale above 1, zoom in) or together (below 1, zoom out) around (x, y), default the screen center, optionally turning them by angle degrees clockwise. A swipe that starts within 10 pt of the screen edge (16 pt at the bottom) is a system edge gesture: up from the bottom goes home, a short swipe up from the bottom with a long durationMs opens the app switcher, down from the top shows Notification Center, down from the top-right corner shows Control Center.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['tap', 'swipe', 'pinch', 'type', 'key', 'button', 'rotate', 'fold'],
        },
        x: { type: 'number', description: 'Logical X point (tap, or the center of a pinch).' },
        y: { type: 'number', description: 'Logical Y point (tap, or the center of a pinch).' },
        scale: { type: 'number', description: 'Pinch: final finger distance over the starting one (2 zooms in, 0.5 zooms out).' },
        angle: {
          type: 'number',
          description:
            'Pinch: degrees the fingers turn clockwise (two-finger rotation); default 0. Fold with state "half_open": the hinge angle, 1-179 degrees (default 130).',
        },
        identifier: { type: 'string', description: 'Tap element matching accessibility identifier.' },
        label: { type: 'string', description: 'Tap element matching accessibility label.' },
        fromX: { type: 'number' },
        fromY: { type: 'number' },
        toX: { type: 'number' },
        toY: { type: 'number' },
        durationMs: { type: 'number' },
        text: { type: 'string', description: 'Text to type (action="type").' },
        key: {
          type: 'string',
          description: 'Named key (Enter, Backspace, Tab, Escape, Space, Delete, ArrowUp/Down/Left/Right) or HID usage code.',
        },
        button: {
          type: 'string',
          enum: ['home', 'lock', 'siri'],
          description: 'Hardware button (action="button").',
        },
        orientation: {
          type: 'string',
          enum: ['portrait', 'landscape'],
          description: 'Target orientation (action="rotate").',
        },
        state: {
          type: 'string',
          enum: ['closed', 'half_open', 'open'],
          description:
            'action="fold", for a foldable such as the iPhone Duo: closed (hinge at 0 degrees) shows the cover screen; open (180) the inner screen; half_open holds the hinge at `angle` (default 130), with the inner screen in use from 100 degrees and the cover up to 80. If the simulator does not move to that screen, the fold may put the device to sleep and wake it, which leaves the lock screen.',
        },
        udid: { type: 'string' },
      },
      required: ['action'],
    },
  },
  {
    name: 'sim_capture',
    title: 'Capture Simulator Screenshot or Logs',
    description:
      'Capture a current simulator screenshot (cached as a sim:// resource) or retrieve recent filtered console logs.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['screenshot', 'logs'],
          description: 'Capture screenshot or recent console logs (default "screenshot").',
        },
        processFilter: { type: 'string', description: 'Optional process or substring filter for logs.' },
        includeSystem: {
          type: 'boolean',
          description:
            'Also return logs from iOS system processes (many lines per second, mostly harmless errors from services the simulator lacks). By default only apps installed on the simulator are returned.',
        },
        sinceSeconds: { type: 'number', description: 'Lookback window in seconds when querying on-demand logs (default 60).' },
        limit: { type: 'number', description: 'Max log lines to return (default 80).' },
        udid: { type: 'string' },
      },
    },
  },
];

const APP_ONLY_TOOLS = [
  {
    name: 'app_device_frame',
    title: 'Get Device Frame',
    description: "App-only: the simulator model's frame drawn from Xcode's device artwork, and its screen's shape (screen \"inner\": a foldable's inner screen).",
    inputSchema: { type: 'object', properties: { udid: { type: 'string' }, screen: { type: 'string', enum: ['cover', 'inner'] } }, required: ['udid'] },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_state',
    title: 'Get App State',
    description: 'App-only state refresh (includes private loopback WS URL).',
    inputSchema: {
      type: 'object',
      properties: { refreshEnv: { type: 'boolean' }, remeasureScreen: { type: 'boolean' } },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_select_device',
    title: 'Select / Boot Simulator',
    description: 'App-only device switcher & boot trigger.',
    inputSchema: {
      type: 'object',
      properties: { udid: { type: 'string' }, boot: { type: 'boolean' } },
      required: ['udid'],
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_toggle_demo',
    title: 'Toggle Demo Mode',
    description: 'Switch between Demo Mode (zero-Xcode MockBackend) and live macOS backend.',
    inputSchema: { type: 'object', properties: { enabled: { type: 'boolean' } }, required: ['enabled'] },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_next_frame',
    title: 'Zero-CSP Fallback Frame',
    description: 'Fetches a single frame over tools/call when local WebSocket is unavailable.',
    inputSchema: { type: 'object', properties: {} },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_interact',
    title: 'App-Only Manual Input Fallback',
    description: 'Forwards manual pointer/keyboard/button input over MCP when WebSocket is unavailable.',
    inputSchema: {
      type: 'object',
      properties: {
        expectedUdid: { type: 'string' },
        type: { type: 'string', enum: ['tap', 'swipe', 'type', 'key', 'button'] },
        x: { type: 'number' },
        y: { type: 'number' },
        fromX: { type: 'number' },
        fromY: { type: 'number' },
        toX: { type: 'number' },
        toY: { type: 'number' },
        durationMs: { type: 'number' },
        text: { type: 'string' },
        key: { type: 'string' },
        button: { type: 'string', enum: ['home', 'lock', 'siri'] },
      },
      required: ['type', 'expectedUdid'],
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_inspect_point',
    title: 'Inspect Point for DevTools Overlay',
    description: 'Returns accessibility node at logical (x, y) or full node list for overlay highlighting.',
    inputSchema: {
      type: 'object',
      properties: {
        x: { type: 'number' },
        y: { type: 'number' },
        all: { type: 'boolean' },
        expectedUdid: { type: 'string' },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_save_annotation',
    title: 'Save Screenshot or Annotation Artifact',
    description: 'Persists a PNG/JPEG base64 image to PLUGIN_DATA and returns an immutable sim:// resource URI.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['screenshots', 'annotations'] },
        mimeType: { type: 'string', enum: ['image/png', 'image/jpeg'] },
        dataBase64: { type: 'string' },
      },
      required: ['dataBase64'],
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_save_logs',
    title: 'Save Immutable Log Snapshot',
    description: 'Persists filtered log text as an immutable sim://logs/<id>.txt resource.',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_control',
    title: 'App-Only Device Control',
    description: 'Executes UI toolbar actions (rotate, fold, appearance, statusBar, shutdown, button, prefs).',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string' },
        expectedUdid: { type: 'string' },
        payload: { type: 'object' },
      },
      required: ['action'],
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_logs',
    title: 'Get Recent Logs',
    description: 'Returns recent simulator console logs tagged with their source UDID.',
    inputSchema: {
      type: 'object',
      properties: { processFilter: { type: 'string' }, limit: { type: 'number' }, includeSystem: { type: 'boolean' }, preferLive: { type: 'boolean' } },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
];

export function createIosSimulatorMcpServer(deps: ServerDeps): Server {
  const { manager, store, hub, htmlPath } = deps;
  const build = deps.build ?? { version: '0.0.0', buildId: 'dev' };

  const server = new Server(
    { name: 'antigravity-ios-simulator', version: build.version },
    // listChanged: after the launcher swaps in an updated server it tells the host to re-read tools and resources.
    { capabilities: { tools: { listChanged: true }, resources: { listChanged: true } } },
  );

  function clientSupportsMcpApps(): boolean {
    const uiCap = getUiCapability(server.getClientCapabilities() as any);
    return Boolean(uiCap?.mimeTypes?.includes(RESOURCE_MIME_TYPE));
  }

  function buildResourceMeta() {
    const port = hub.getPort();
    const connectDomains = port > 0 ? [`ws://127.0.0.1:${port}`, `http://127.0.0.1:${port}`] : [];
    return {
      ui: {
        prefersBorder: false,
        csp: { connectDomains },
        permissions: { clipboardWrite: {} },
      },
    };
  }

  /** The state the panes show, from what the server already knows (the hub pushes it as it changes). */
  function stateNow(): AppState {
    return {
      env: manager.getEnv(),
      capabilities: manager.getCapabilities(),
      demoMode: manager.isDemoMode(),
      devices: manager.getDevicesCache(),
      activeUdid: manager.getActiveUdid(),
      activeDevice: manager.getActiveDevice(),
      prefs: store.loadPrefs(),
      version: build.version,
      buildId: build.buildId,
    };
  }
  hub.setStateSource(stateNow);

  /** `refreshDevices: false` answers from the device list as last read, for a response that must not wait on simctl. */
  async function buildPublicSnapshot(refreshEnv = false, refreshDevices = true): Promise<PublicAppSnapshot> {
    if (refreshEnv) {
      // Every caller that refreshes the environment can swap the driver (for example after AXe is
      // installed), so the stream restart lives here rather than in any single tool handler.
      const prevKind = manager.getBackend().capabilities.kind;
      await manager.refreshEnv();
      if (manager.getBackend().capabilities.kind !== prevKind) hub.restartStream();
    }
    if (refreshDevices || manager.getDevicesCache().length === 0) await manager.refreshDevices();
    // With its version, so a pane can order it against the states the hub pushes.
    return hub.currentState() ?? { ...stateNow(), stateVersion: 0 };
  }

  async function buildPrivateSnapshot(refreshEnv = false, refreshDevices = true): Promise<PrivateAppSnapshot> {
    const pub = await buildPublicSnapshot(refreshEnv, refreshDevices);
    return {
      ...pub,
      wsUrl: hub.getWsUrl(),
      httpUrl: hub.getHttpUrl(),
      port: hub.getPort(),
    };
  }

  /**
   * Resolves a single concrete simulator device without mutating global pane selection
   * unless `selectInPane` is explicitly true. Rejects wildcard selectors such as "all" or "booted".
   */
  async function resolveTargetDevice(
    explicitUdid?: string,
    options: { selectInPane?: boolean } = {},
  ): Promise<DeviceInfo> {
    const devices =
      manager.getDevicesCache().length > 0 ? manager.getDevicesCache() : await manager.refreshDevices();

    if (explicitUdid !== undefined) {
      const requested = String(explicitUdid).trim();
      let matched = devices.find((d) => d.udid === requested);
      if (!matched) {
        const fresh = await manager.refreshDevices();
        matched = fresh.find((d) => d.udid === requested);
      }
      if (!matched) {
        throw new Error(
          `Unknown or non-specific simulator UDID "${requested}". Call sim_device(action="list") and pass a single device UDID.`,
        );
      }
      if (options.selectInPane && manager.getActiveUdid() !== matched.udid) {
        manager.setActiveUdid(matched.udid);
        hub.restartStream();
        hub.publishState();
      }
      return matched;
    }

    const active = manager.getActiveDevice();
    if (active) return active;

    const fresh = await manager.refreshDevices();
    const fallback = manager.getActiveDevice() ?? fresh[0];
    if (!fallback) {
      throw new Error(
        'No available iOS Simulator found. Open the iOS Simulator panel to set up Xcode or enable Demo Mode.',
      );
    }
    return fallback;
  }

  // --- Resources ---
  server.setRequestHandler(ListResourcesRequestSchema, async () => {
    const artifacts = store.listArtifacts().map((a) => ({
      uri: a.uri,
      name: `${a.kind}-${a.id}`,
      mimeType: a.mimeType,
    }));
    return {
      resources: [
        {
          uri: APP_URI,
          name: 'iOS Simulator Workbench',
          mimeType: 'text/html;profile=mcp-app',
          _meta: buildResourceMeta(),
        },
        {
          uri: STATE_URI,
          name: 'simulator-state.json',
          description: 'Current simulator device state, capabilities, and recent manual user actions',
          mimeType: 'application/json',
        },
        {
          uri: LOGS_URI,
          name: 'recent-logs.txt',
          description: 'Recent simulator console log lines',
          mimeType: 'text/plain',
        },
        ...artifacts,
      ],
    };
  });

  server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
    const { uri } = req.params;

    if (uri === APP_URI) {
      const html = fs.readFileSync(htmlPath, 'utf8');
      return {
        contents: [
          {
            uri: APP_URI,
            mimeType: 'text/html;profile=mcp-app',
            text: html,
            _meta: buildResourceMeta(),
          },
        ],
      };
    }

    if (uri === STATE_URI) {
      const state = {
        env: manager.getEnv(),
        demoMode: manager.isDemoMode(),
        capabilities: manager.getCapabilities(),
        activeDevice: manager.getActiveDevice(),
        recentUserActions: manager.coordinator.getRecentSteps(15),
        wsClients: hub.getClientCount(),
        timestamp: new Date().toISOString(),
      };
      return {
        contents: [
          {
            uri: STATE_URI,
            mimeType: 'application/json',
            text: JSON.stringify(state, null, 2),
          },
        ],
      };
    }

    if (uri === LOGS_URI) {
      const udid = manager.getActiveUdid();
      const entries = udid ? await manager.getBackend().getRecentLogs(udid, { limit: 120 }) : [];
      const text =
        entries.length > 0
          ? entries.map((e) => `${e.ts} [${e.level}] ${e.process}: ${e.message}`).join('\n')
          : '(no logs yet from apps installed on this simulator; sim_capture with action "logs" and includeSystem: true also returns iOS system logs)';
      return {
        contents: [{ uri: LOGS_URI, mimeType: 'text/plain', text }],
      };
    }

    const artifact = store.readArtifact(uri);
    if (artifact) {
      if (artifact.mimeType.startsWith('text/')) {
        return {
          contents: [
            {
              uri,
              mimeType: artifact.mimeType,
              text: artifact.data.toString('utf8'),
            },
          ],
        };
      }
      return {
        contents: [
          {
            uri,
            mimeType: artifact.mimeType,
            blob: artifact.data.toString('base64'),
          },
        ],
      };
    }

    throw new Error(`Unknown resource URI: ${uri}`);
  });

  // --- Tools (gate app-only helpers strictly on negotiated MCP Apps UI capability) ---
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: clientSupportsMcpApps() ? [...MODEL_TOOLS, ...APP_ONLY_TOOLS] : MODEL_TOOLS,
  }));

  // --- Tool Execution ---
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const { name, arguments: rawArgs } = req.params;
    const args = (rawArgs ?? {}) as Record<string, any>;

    // Block app-only helpers on plain MCP / CLI clients that never negotiated MCP Apps UI
    if (name.startsWith('app_') && !clientSupportsMcpApps()) {
      throw new Error(`Tool "${name}" is app-only and requires an MCP Apps-capable host.`);
    }

    // 1. Model Tool: sim_device
    if (name === 'sim_device') {
      const action = String(args.action || 'open');

      if (action === 'open' || action === 'list') {
        if (action === 'open' && args.udid !== undefined) {
          await resolveTargetDevice(String(args.udid), { selectInPane: true });
        }
        const snapshot = await buildPublicSnapshot(action === 'open');
        const dev = snapshot.activeDevice;
        const summary = dev
          ? `Active simulator: ${dev.name} (${dev.runtime}, ${dev.state}) — screenPoints ${dev.screenPoints.width}x${dev.screenPoints.height} pt (${dev.orientation}${dev.fold ? `, ${FOLD_WORDS[dev.fold.position]}${dev.fold.position === 'half_open' ? ` at ${Math.round(dev.fold.hinge)} degrees` : ''}, ${dev.fold.screen} screen in use` : ''}), backend=${snapshot.capabilities.label}.`
          : `iOS Simulator panel opened. Environment state: ${snapshot.env.state} — ${snapshot.env.message}`;
        return {
          content: [{ type: 'text', text: summary }],
          structuredContent: snapshot,
        };
      }

      if (action === 'recent_user_actions') {
        const steps = manager.coordinator.getRecentSteps(20);
        return {
          content: [
            {
              type: 'text',
              text:
                steps.length > 0
                  ? steps.map((s) => `${s.ts} [${s.kind}] ${s.summary}`).join('\n')
                  : 'No recent manual user actions recorded.',
            },
          ],
          structuredContent: { steps },
        };
      }

      // Resolve target without prematurely switching pane before boot completes
      const target = await resolveTargetDevice(args.udid !== undefined ? String(args.udid) : undefined);
      const udid = target.udid;
      const backend = manager.getBackend();

      if (action === 'boot') {
        const device = await manager.bootDevice(udid);
        manager.setActiveUdid(device.udid);
        const snapshot = await buildPublicSnapshot();
        hub.restartStream();
        hub.publishState();
        return {
          content: [
            {
              type: 'text',
              text: `Booted ${device.name} (${device.udid}) — screenPoints ${device.screenPoints.width}x${device.screenPoints.height} pt.`,
            },
          ],
          structuredContent: snapshot,
        };
      }

      if (action === 'shutdown') {
        await backend.shutdown(udid);
        const snapshot = await buildPublicSnapshot();
        if (udid === manager.getActiveUdid()) {
          hub.restartStream();
          hub.publishState();
        }
        return {
          content: [{ type: 'text', text: `Shut down simulator ${target.name} (${udid}).` }],
          structuredContent: snapshot,
        };
      }

      if (action === 'install') {
        if (!args.appPath) throw new Error('appPath is required for action="install".');
        await backend.install(udid, String(args.appPath));
        return { content: [{ type: 'text', text: `Installed ${args.appPath} onto ${target.name} (${udid}).` }] };
      }

      if (action === 'launch') {
        if (!args.bundleId) throw new Error('bundleId is required for action="launch".');
        const res = await backend.launch(udid, String(args.bundleId));
        const dims = `${target.screenPoints.width}x${target.screenPoints.height} pt`;
        return {
          content: [
            {
              type: 'text',
              text: `Launched ${args.bundleId} (pid=${res.pid ?? 'unknown'}) on ${target.name} (${udid}, ${dims}).`,
            },
          ],
          structuredContent: { udid, bundleId: args.bundleId, pid: res.pid, screenPoints: target.screenPoints },
        };
      }

      if (action === 'terminate') {
        if (!args.bundleId) throw new Error('bundleId is required for action="terminate".');
        await backend.terminate(udid, String(args.bundleId));
        return { content: [{ type: 'text', text: `Terminated ${args.bundleId} on ${udid}.` }] };
      }

      if (action === 'open_url') {
        if (!args.url) throw new Error('url is required for action="open_url".');
        await backend.openUrl(udid, String(args.url));
        return { content: [{ type: 'text', text: `Opened ${args.url} on ${udid}.` }] };
      }

      if (action === 'appearance') {
        const appearance = (args.appearance === 'light' ? 'light' : 'dark') as Appearance;
        await backend.setAppearance(udid, appearance);
        return { content: [{ type: 'text', text: `Set appearance to ${appearance} on ${udid}.` }] };
      }

      if (action === 'status_bar') {
        await backend.setStatusBar(udid, (args.statusBar ?? { time: '9:41' }) as StatusBarOptions);
        return { content: [{ type: 'text', text: `Updated status bar on ${udid}.` }] };
      }

      if (action === 'location') {
        await backend.setLocation(udid, Number(args.lat), Number(args.lon));
        return { content: [{ type: 'text', text: `Set location to (${args.lat}, ${args.lon}) on ${udid}.` }] };
      }

      throw new Error(`Unsupported sim_device action: ${action}`);
    }

    // 2. Model Tool: sim_inspect
    if (name === 'sim_inspect') {
      const target = await resolveTargetDevice(args.udid !== undefined ? String(args.udid) : undefined);
      const tree = await manager.describeUi(target.udid);
      const mode = String(args.mode || 'tree');

      if (mode === 'point') {
        const hit = hitTestAxNode(tree, Number(args.x ?? 0), Number(args.y ?? 0));
        return {
          content: [
            {
              type: 'text',
              text: hit
                ? formatAxTree(hit, { maxDepth: 2 }).text
                : `No visible element found at (${args.x}, ${args.y}) pt.`,
            },
          ],
          structuredContent: { node: hit },
        };
      }

      const formatted = formatAxTree(tree, {
        marker: mode === 'marker' ? String(args.marker || '') : undefined,
        maxDepth: args.maxDepth !== undefined ? Number(args.maxDepth) : undefined,
        maxChars: args.maxChars !== undefined ? Number(args.maxChars) : undefined,
      });

      const header = `# ${target.name} (${target.screenPoints.width}x${target.screenPoints.height} pt, ${target.orientation}) — ${formatted.nodeCount} nodes\n`;

      return {
        content: [{ type: 'text', text: `${header}${formatted.text}` }],
        structuredContent: formatted,
      };
    }

    // 3. Model Tool: sim_interact
    if (name === 'sim_interact') {
      const target = await resolveTargetDevice(args.udid !== undefined ? String(args.udid) : undefined);
      const udid = target.udid;
      await manager.coordinator.waitForHumanLease();
      const backend = manager.getBackend();
      const action = String(args.action);

      if (action === 'tap') {
        let tx = args.x !== undefined ? Number(args.x) : undefined;
        let ty = args.y !== undefined ? Number(args.y) : undefined;
        let matchedLabel = '';
        if (tx === undefined || ty === undefined) {
          if (!args.identifier && !args.label) {
            throw new Error('Provide either (x, y) coordinates or identifier/label for tap.');
          }
          const tree = await manager.describeUi(udid);
          const match = findAxNodeByQuery(tree, {
            identifier: args.identifier ? String(args.identifier) : undefined,
            label: args.label ? String(args.label) : undefined,
          });
          if (!match) {
            throw new Error(`No UI element matched identifier="${args.identifier ?? ''}" label="${args.label ?? ''}".`);
          }
          tx = match.center.x;
          ty = match.center.y;
          matchedLabel = match.node.label || match.node.identifier || match.node.type;
        }
        if (!(await hub.tapDirect(udid, tx, ty))) await backend.tap(udid, tx, ty);
        return {
          content: [
            {
              type: 'text',
              text: `Tapped (${Math.round(tx)}, ${Math.round(ty)}) pt${matchedLabel ? ` [${matchedLabel}]` : ''}.`,
            },
          ],
        };
      }

      if (action === 'swipe') {
        const swipe = [Number(args.fromX), Number(args.fromY), Number(args.toX), Number(args.toY), args.durationMs ? Number(args.durationMs) : 250] as const;
        if (!(await hub.swipeDirect(udid, ...swipe))) await backend.swipe(udid, ...swipe);
        return {
          content: [
            {
              type: 'text',
              text: `Swiped (${args.fromX},${args.fromY}) -> (${args.toX},${args.toY}) pt.`,
            },
          ],
        };
      }

      if (action === 'pinch') {
        const W = target.orientation === 'landscape' ? Math.max(target.screenPoints.width, target.screenPoints.height) : target.screenPoints.width;
        const H = target.orientation === 'landscape' ? Math.min(target.screenPoints.width, target.screenPoints.height) : target.screenPoints.height;
        const cx = args.x !== undefined ? Number(args.x) : W / 2;
        const cy = args.y !== undefined ? Number(args.y) : H / 2;
        const scale = args.scale !== undefined ? Number(args.scale) : 1;
        const angle = args.angle !== undefined ? Number(args.angle) : 0;
        if (!(scale > 0) || !Number.isFinite(angle) || (scale === 1 && angle === 0)) {
          throw new Error('A pinch needs scale (above 1 zooms in, below 1 zooms out) and/or angle (degrees).');
        }
        const durationMs = args.durationMs ? Number(args.durationMs) : 400;
        if (!(await hub.pinchDirect(udid, cx, cy, scale, angle, durationMs))) {
          throw new Error("A pinch needs the plugin's input helper, which is not available for this simulator right now.");
        }
        return {
          content: [{ type: 'text', text: `Pinched around (${Math.round(cx)}, ${Math.round(cy)}) pt: scale ${scale}${angle ? `, turned ${angle}°` : ''}.` }],
        };
      }

      if (action === 'type') {
        const text = String(args.text ?? '');
        if (!(await hub.typeDirect(udid, text))) await backend.typeText(udid, text);
        return { content: [{ type: 'text', text: `Typed ${String(args.text ?? '').length} characters.` }] };
      }

      if (action === 'key') {
        const key = String(args.key ?? '');
        if (!(await hub.keyDirect(udid, key))) await backend.pressKey(udid, key);
        return { content: [{ type: 'text', text: `Pressed key "${args.key}".` }] };
      }

      if (action === 'button') {
        const btn = String(args.button || 'home') as HardwareButton;
        if (!(await hub.buttonDirect(udid, btn))) await backend.pressButton(udid, btn);
        return { content: [{ type: 'text', text: `Pressed hardware button "${btn}".` }] };
      }

      if (action === 'fold') {
        const degrees = foldDegrees(args.state, args.angle);
        if (degrees === null) throw new Error('action="fold" needs state: "closed", "open" or "half_open" (with angle 1-179, default 130).');
        const result = await hub.fold(udid, degrees);
        if (!result) throw new Error(`${target.name} does not fold, or its input helper is not available.`);
        await manager.refreshDevices();
        hub.publishState();
        await manager.waitForSettledTree(udid);
        const device = manager.getActiveDevice();
        const short = device ? Math.min(device.screenPoints.width, device.screenPoints.height) : 0;
        const long = device ? Math.max(device.screenPoints.width, device.screenPoints.height) : 0;
        const size = !device
          ? ''
          : device.orientation === 'landscape'
            ? ` The screen is now ${long}x${short} pt (landscape).`
            : ` The screen is now ${short}x${long} pt (portrait).`;
        return {
          content: [
            {
              type: 'text',
              text: `${describeFold(target.name, result)}${size}`,
            },
          ],
        };
      }

      if (action === 'rotate') {
        const next: Orientation =
          args.orientation === 'landscape' || args.orientation === 'portrait'
            ? args.orientation
            : target.orientation === 'landscape'
              ? 'portrait'
              : 'landscape';
        const device = hub.deviceOrientation(udid);
        // Landscape keeps whichever landscape the device is already in, otherwise turns it to the left.
        const to: UIKitOrientation = next === 'portrait' ? 1 : device && isLandscape(device) ? device : 3;
        const onScreen = await hub.rotate(udid, to);
        if (onScreen === null) await backend.setOrientation(udid, next);
        await manager.refreshDevices();
        if (udid === manager.getActiveUdid()) {
          hub.publishState();
        }
        const text =
          onScreen === null || onScreen === next
            ? `Rotated simulator to ${next}.`
            : `Rotated the device to ${next}; the app on screen was still in ${onScreen} after 2.5 s, so it likely does not support ${next} (check with sim_inspect if it may still be turning).`;
        return { content: [{ type: 'text', text }] };
      }

      throw new Error(`Unsupported sim_interact action: ${action}`);
    }

    // 4. Model Tool: sim_capture
    if (name === 'sim_capture') {
      const target = await resolveTargetDevice(args.udid !== undefined ? String(args.udid) : undefined);
      const udid = target.udid;
      const action = String(args.action || 'screenshot');

      if (action === 'logs') {
        const entries = await manager.getBackend().getRecentLogs(udid, {
          sinceSeconds: args.sinceSeconds !== undefined ? Number(args.sinceSeconds) : undefined,
          processFilter: args.processFilter ? String(args.processFilter) : undefined,
          limit: args.limit !== undefined ? Number(args.limit) : 80,
          includeSystem: args.includeSystem === true,
        });
        const text =
          entries.length > 0
            ? entries.map((e) => `${e.ts} [${e.level}] ${e.process}: ${e.message}`).join('\n')
            : args.includeSystem === true
              ? '(no recent logs matching filter)'
              : '(no recent logs from apps installed on this simulator matching the filter; pass includeSystem: true to include iOS system processes)';
        return { content: [{ type: 'text', text }], structuredContent: { udid, count: entries.length, entries } };
      }

      const frame = await manager.captureScreen(udid, await hub.interfaceOrientation(udid));
      const artifact = store.saveArtifact('screenshots', frame.data, frame.mimeType);
      return {
        content: [
          { type: 'text', text: `Captured screenshot (${frame.mimeType}, ${frame.data.length} bytes) -> ${artifact.uri}` },
          { type: 'image', data: frame.data.toString('base64'), mimeType: frame.mimeType },
        ],
        structuredContent: { uri: artifact.uri, mimeType: frame.mimeType, bytes: frame.data.length },
      };
    }

    // --- App-Only Tools (MCP Apps-capable hosts only) ---
    if (name === 'app_state') {
      if (args.remeasureScreen) await manager.remeasureActiveScreen();
      // While panes are open the hub keeps the device list current, so a pane's request does not list the simulators.
      const snapshot = await buildPrivateSnapshot(Boolean(args.refreshEnv), !hub.followsDevices());
      return { content: [{ type: 'text', text: 'ok' }], structuredContent: snapshot };
    }

    if (name === 'app_device_frame') {
      const frame = await manager.deviceFrame(String(args.udid), args.screen === 'inner' ? 'inner' : 'cover');
      return { content: [{ type: 'text', text: frame ? 'ok' : 'no-frame' }], structuredContent: { frame } };
    }

    if (name === 'app_select_device') {
      // The chosen simulator becomes the active one right away, so every pane and refresh shows it (never the one
      // being left) while it boots in the background; streams start once it is booted.
      const target = await resolveTargetDevice(String(args.udid));
      const switching = manager.getActiveUdid() !== target.udid;
      manager.setActiveUdid(target.udid);
      manager.setPreferredUdid(target.udid);
      store.savePrefs({ lastUdid: target.udid });
      if (args.boot && target.state !== 'Booted') {
        void manager
          .bootDevice(target.udid)
          .then(() => {
            if (manager.getActiveUdid() === target.udid) hub.restartStream();
          })
          .catch((err: any) => {
            hub.broadcastJson({ type: 'notice', message: `Could not boot ${target.name}: ${String(err?.message || err).trim()}` });
          })
          .finally(() => hub.publishState());
      }
      if (switching) hub.restartStream();
      hub.publishState();
      const snapshot = await buildPrivateSnapshot(false, false);
      return { content: [{ type: 'text', text: 'ok' }], structuredContent: snapshot };
    }

    if (name === 'app_toggle_demo') {
      const enabled = Boolean(args.enabled);
      manager.setDemoMode(enabled);
      store.savePrefs({ demoMode: enabled });
      const snapshot = await buildPrivateSnapshot(!enabled);
      hub.restartStream();
      return { content: [{ type: 'text', text: 'ok' }], structuredContent: snapshot };
    }

    if (name === 'app_next_frame') {
      const udid = manager.getActiveUdid();
      if (!udid) return { content: [{ type: 'text', text: 'no-device' }], structuredContent: { ok: false } };
      const frame = await manager.captureScreen(udid, await hub.interfaceOrientation(udid));
      return {
        content: [{ type: 'text', text: `frame-${frame.seq}` }],
        structuredContent: {
          ok: true,
          udid,
          seq: frame.seq,
          mimeType: frame.mimeType,
          dataBase64: frame.data.toString('base64'),
        },
      };
    }

    if (name === 'app_interact') {
      const activeUdid = manager.getActiveUdid();
      const expectedUdid = typeof args.expectedUdid === 'string' ? args.expectedUdid.trim() : '';
      if (!activeUdid || !expectedUdid || expectedUdid !== activeUdid) {
        throw new Error(
          `Stale manual input ignored: displayed frame (${expectedUdid || 'none'}) does not match active simulator (${activeUdid || 'none'}).`,
        );
      }
      const backend = manager.getBackend();
      const type = String(args.type);
      if (type === 'tap') {
        manager.coordinator.recordHumanStep({
          kind: 'tap',
          summary: `Tapped (${Math.round(args.x)}, ${Math.round(args.y)})`,
          x: Math.round(args.x),
          y: Math.round(args.y),
        });
        await backend.tap(activeUdid, Number(args.x), Number(args.y));
      } else if (type === 'swipe') {
        manager.coordinator.recordHumanStep({
          kind: 'swipe',
          summary: `Swiped (${Math.round(args.fromX)},${Math.round(args.fromY)}) -> (${Math.round(args.toX)},${Math.round(args.toY)})`,
        });
        await backend.swipe(
          activeUdid,
          Number(args.fromX),
          Number(args.fromY),
          Number(args.toX),
          Number(args.toY),
          args.durationMs ? Number(args.durationMs) : 200,
        );
      } else if (type === 'type') {
        manager.coordinator.recordHumanStep({ kind: 'type', summary: `Typed ${String(args.text ?? '').length} chars` });
        await backend.typeText(activeUdid, String(args.text ?? ''));
      } else if (type === 'key') {
        manager.coordinator.recordHumanStep({ kind: 'key', summary: `Pressed key ${args.key}` });
        await backend.pressKey(activeUdid, String(args.key ?? ''));
      } else if (type === 'button') {
        const btn = String(args.button || 'home') as HardwareButton;
        manager.coordinator.recordHumanStep({ kind: 'button', summary: `Pressed ${btn} button` });
        await backend.pressButton(activeUdid, btn);
      } else {
        throw new Error(`Unsupported app_interact type: ${type}`);
      }
      return { content: [{ type: 'text', text: 'ok' }], structuredContent: { ok: true } };
    }

    if (name === 'app_inspect_point') {
      const expectedUdid = typeof args.expectedUdid === 'string' ? args.expectedUdid.trim() : '';
      if (expectedUdid) {
        const activeUdid = manager.getActiveUdid();
        if (!activeUdid || expectedUdid !== activeUdid) {
          throw new Error(
            `Stale inspect request ignored: pane device (${expectedUdid}) does not match active simulator (${activeUdid || 'none'}).`,
          );
        }
      }
      const target = await resolveTargetDevice(expectedUdid || undefined);
      const tree = await manager.describeUi(target.udid);
      if (args.all) {
        return { content: [{ type: 'text', text: 'ok' }], structuredContent: { udid: target.udid, tree } };
      }
      const node = hitTestAxNode(tree, Number(args.x ?? 0), Number(args.y ?? 0));
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: {
          udid: target.udid,
          node,
          compact: node ? formatAxTree(node, { maxDepth: 2 }).text : null,
        },
      };
    }

    if (name === 'app_save_annotation') {
      const kind = args.kind === 'screenshots' ? 'screenshots' : 'annotations';
      const mimeType = args.mimeType === 'image/jpeg' ? 'image/jpeg' : 'image/png';
      const data = Buffer.from(String(args.dataBase64), 'base64');
      const artifact = store.saveArtifact(kind, data, mimeType);
      return {
        content: [{ type: 'text', text: artifact.uri }],
        structuredContent: { uri: artifact.uri, mimeType: artifact.mimeType, bytes: data.length },
      };
    }

    if (name === 'app_save_logs') {
      const data = Buffer.from(String(args.text ?? ''), 'utf8');
      const artifact = store.saveArtifact('logs', data, 'text/plain');
      return {
        content: [{ type: 'text', text: artifact.uri }],
        structuredContent: { uri: artifact.uri, mimeType: artifact.mimeType, bytes: data.length },
      };
    }

    if (name === 'app_control') {
      const action = String(args.action);
      const payload = (args.payload ?? {}) as Record<string, any>;

      if (action === 'save_prefs') {
        const prefs = store.savePrefs(payload);
        if (payload.showSystemLogs !== undefined) hub.setLogScope(prefs.showSystemLogs === true);
        hub.publishState();
        return { content: [{ type: 'text', text: 'ok' }], structuredContent: { prefs } };
      }

      const activeUdid = manager.getActiveUdid();
      const expectedUdid = typeof args.expectedUdid === 'string' ? args.expectedUdid.trim() : '';
      if (!activeUdid || !expectedUdid || expectedUdid !== activeUdid) {
        throw new Error(
          `Stale toolbar action "${action}" ignored: pane device (${expectedUdid || 'none'}) does not match active simulator (${activeUdid || 'none'}).`,
        );
      }

      const target = await resolveTargetDevice(activeUdid);
      const backend = manager.getBackend();

      if (action === 'rotate') {
        // The pane names the device orientation it is animating to; without one, toggle portrait and landscape.
        const current = hub.deviceOrientation(target.udid) ?? (target.orientation === 'landscape' ? 3 : 1);
        const to: UIKitOrientation = isUIKitOrientation(payload.to) ? payload.to : isLandscape(current) ? 1 : 3;
        const next = toPortraitOrLandscape(to);
        const onScreen = await hub.rotate(target.udid, to, false);
        if (onScreen === null) await backend.setOrientation(target.udid, next);
        manager.coordinator.recordHumanStep({ kind: 'rotate', summary: `Rotated to ${next}` });
      } else if (action === 'fold') {
        const degrees = foldDegrees(payload.state, payload.angle);
        if (degrees === null) throw new Error('A fold needs state: "closed", "open" or "half_open", or an angle.');
        // A slider being dragged sends quick moves (here only when the pane has no live connection); the last one, on
        // release, waits for the screen. A quick move answers at once, without the full state.
        const result = await hub.fold(target.udid, degrees, payload.quick === true);
        if (!result) throw new Error(`${target.name} does not fold, or its input helper is not available.`);
        if (payload.quick === true) return { content: [{ type: 'text', text: 'ok' }] };
        manager.coordinator.recordHumanStep({ kind: 'fold', summary: describeFold('It', result) });
      } else if (action === 'appearance') {
        const appearance = (payload.appearance === 'light' ? 'light' : 'dark') as Appearance;
        await backend.setAppearance(target.udid, appearance);
      } else if (action === 'status_bar') {
        await backend.setStatusBar(target.udid, payload as StatusBarOptions);
      } else if (action === 'shutdown') {
        await backend.shutdown(target.udid);
      } else if (action === 'button') {
        const btn = String(payload.button || 'home') as HardwareButton;
        manager.coordinator.recordHumanStep({ kind: 'button', summary: `Pressed ${btn}` });
        if (!(await hub.buttonDirect(target.udid, btn))) await backend.pressButton(target.udid, btn);
      } else if (action === 'open_url' && payload.url) {
        await backend.openUrl(target.udid, String(payload.url));
      }

      const snapshot = await buildPrivateSnapshot();
      if (action === 'shutdown') {
        hub.restartStream();
        hub.publishState();
      }
      return { content: [{ type: 'text', text: 'ok' }], structuredContent: snapshot };
    }

    if (name === 'app_logs') {
      const udid = manager.getActiveUdid();
      const entries = udid
        ? await manager.getBackend().getRecentLogs(udid, {
            processFilter: args.processFilter ? String(args.processFilter) : undefined,
            limit: args.limit !== undefined ? Number(args.limit) : 100,
            includeSystem: args.includeSystem === true,
            preferLive: args.preferLive === true,
          })
        : [];
      return { content: [{ type: 'text', text: 'ok' }], structuredContent: { udid, entries } };
    }

    throw new Error(`Unknown tool: ${name}`);
  });

  return server;
}
