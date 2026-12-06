import fs from 'node:fs';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { findAxNodeByQuery, formatAxTree, hitTestAxNode } from '../shared/ax-format.js';
import type {
  Appearance,
  AppSnapshot,
  HardwareButton,
  Orientation,
  StatusBarOptions,
} from '../shared/types.js';
import type { BackendManager } from '../driver/manager.js';
import type { PluginStore } from './store.js';
import type { SimulatorWsHub } from './ws-hub.js';

export const APP_URI = 'ui://ios-simulator/app.html';
export const STATE_URI = 'sim://state';
export const LOGS_URI = 'sim://logs/recent.txt';

export interface ServerDeps {
  manager: BackendManager;
  store: PluginStore;
  hub: SimulatorWsHub;
  htmlPath: string;
}

export function createIosSimulatorMcpServer(deps: ServerDeps): Server {
  const { manager, store, hub, htmlPath } = deps;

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

  async function buildSnapshot(refreshEnv = false): Promise<AppSnapshot> {
    if (refreshEnv) manager.refreshEnv();
    const devices = await manager.refreshDevices();
    return {
      env: manager.getEnv(),
      capabilities: manager.getBackend().capabilities,
      demoMode: manager.isDemoMode(),
      devices,
      activeUdid: manager.getActiveUdid(),
      activeDevice: manager.getActiveDevice(),
      prefs: store.loadPrefs(),
      wsUrl: hub.getWsUrl(),
      httpUrl: hub.getHttpUrl(),
      port: hub.getPort(),
    };
  }

  async function requireActiveUdid(explicitUdid?: string): Promise<string> {
    if (explicitUdid) {
      manager.setActiveUdid(explicitUdid);
      return explicitUdid;
    }
    if (!manager.getActiveUdid()) {
      await manager.refreshDevices();
    }
    const udid = manager.getActiveUdid();
    if (!udid) {
      throw new Error(
        'No available iOS Simulator found. Open the iOS Simulator panel to set up Xcode or enable Demo Mode.',
      );
    }
    return udid;
  }

  const server = new Server(
    { name: 'antigravity-ios-simulator', version: '0.1.0' },
    { capabilities: { tools: {}, resources: {} } },
  );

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
        capabilities: manager.getBackend().capabilities,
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
      const entries = udid ? manager.getBackend().getRecentLogs(udid, { limit: 120 }) : [];
      const text =
        entries.length > 0
          ? entries.map((e) => `${e.ts} [${e.level}] ${e.process}: ${e.message}`).join('\n')
          : '(no simulator logs recorded yet)';
      return {
        contents: [{ uri: LOGS_URI, mimeType: 'text/plain', text }],
      };
    }

    const artifact = store.readArtifact(uri);
    if (artifact) {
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

  // --- Tools (4 compact model tools + app-only UI controls) ---
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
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
            udid: { type: 'string', description: 'Optional simulator UDID; defaults to active/booted device.' },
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
          'Inspect the active iOS Simulator accessibility hierarchy in a compact text format with logical device point frames (x,y,w,h). Prefer this before taking screenshots.',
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
            maxDepth: { type: 'number', description: 'Max tree depth (default 12).' },
            maxChars: { type: 'number', description: 'Max output chars (default 12000).' },
            udid: { type: 'string' },
          },
        },
      },
      {
        name: 'sim_interact',
        title: 'Interact with Simulator',
        description:
          'Send taps, swipes, text input, keys, hardware buttons, or rotation to the active iOS Simulator using logical device points (pt) or accessibility label/identifier.',
        inputSchema: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              enum: ['tap', 'swipe', 'type', 'key', 'button', 'rotate'],
            },
            x: { type: 'number', description: 'Logical X point (tap).' },
            y: { type: 'number', description: 'Logical Y point (tap).' },
            identifier: { type: 'string', description: 'Tap element matching accessibility identifier.' },
            label: { type: 'string', description: 'Tap element matching accessibility label.' },
            fromX: { type: 'number' },
            fromY: { type: 'number' },
            toX: { type: 'number' },
            toY: { type: 'number' },
            durationMs: { type: 'number' },
            text: { type: 'string', description: 'Text to type (action="type").' },
            key: { type: 'string', description: 'Key name (action="key").' },
            button: {
              type: 'string',
              enum: ['home', 'lock', 'siri', 'volume_up', 'volume_down'],
              description: 'Hardware button (action="button").',
            },
            orientation: {
              type: 'string',
              enum: ['portrait', 'landscape'],
              description: 'Target orientation (action="rotate").',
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
            limit: { type: 'number', description: 'Max log lines to return (default 80).' },
            udid: { type: 'string' },
          },
        },
      },

      // --- App-Only Tools (hidden from model, zero prompt tokens) ---
      {
        name: 'app_state',
        title: 'Get App State',
        description: 'App-only state refresh.',
        inputSchema: { type: 'object', properties: { refreshEnv: { type: 'boolean' } } },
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
        name: 'app_inspect_point',
        title: 'Inspect Point for DevTools Overlay',
        description: 'Returns accessibility node at logical (x, y) or full node list for overlay highlighting.',
        inputSchema: {
          type: 'object',
          properties: { x: { type: 'number' }, y: { type: 'number' }, all: { type: 'boolean' } },
        },
        _meta: { ui: { visibility: ['app'] } },
      },
      {
        name: 'app_save_annotation',
        title: 'Save Screenshot or Annotation Artifact',
        description: 'Persists a PNG/JPEG base64 image to PLUGIN_DATA and returns a sim:// resource URI.',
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
        name: 'app_control',
        title: 'App-Only Device Control',
        description: 'Executes UI toolbar actions (rotate, appearance, statusBar, shutdown, button, prefs).',
        inputSchema: {
          type: 'object',
          properties: {
            action: { type: 'string' },
            payload: { type: 'object' },
          },
          required: ['action'],
        },
        _meta: { ui: { visibility: ['app'] } },
      },
      {
        name: 'app_logs',
        title: 'Get Recent Logs',
        description: 'Returns recent simulator console logs for the UI drawer.',
        inputSchema: {
          type: 'object',
          properties: { processFilter: { type: 'string' }, limit: { type: 'number' } },
        },
        _meta: { ui: { visibility: ['app'] } },
      },
    ],
  }));

  // --- Tool Execution ---
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const { name, arguments: rawArgs } = req.params;
    const args = (rawArgs ?? {}) as Record<string, any>;

    // 1. Model Tool: sim_device
    if (name === 'sim_device') {
      const action = String(args.action || 'open');

      if (action === 'open' || action === 'list') {
        const snapshot = await buildSnapshot(action === 'open');
        if (args.udid && snapshot.devices.some((d) => d.udid === args.udid)) {
          manager.setActiveUdid(String(args.udid));
          snapshot.activeUdid = manager.getActiveUdid();
          snapshot.activeDevice = manager.getActiveDevice();
        }
        const dev = snapshot.activeDevice;
        const summary = dev
          ? `Active simulator: ${dev.name} (${dev.runtime}, ${dev.state}) — screenPoints ${dev.screenPoints.width}x${dev.screenPoints.height} pt (${dev.orientation}), backend=${snapshot.capabilities.label}.`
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

      const udid = await requireActiveUdid(args.udid);
      const backend = manager.getBackend();

      if (action === 'boot') {
        const device = await backend.boot(udid);
        manager.setActiveUdid(device.udid);
        hub.restartStream();
        const snapshot = await buildSnapshot();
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
        hub.restartStream();
        const snapshot = await buildSnapshot();
        return {
          content: [{ type: 'text', text: `Shut down simulator ${udid}.` }],
          structuredContent: snapshot,
        };
      }

      if (action === 'install') {
        if (!args.appPath) throw new Error('appPath is required for action="install".');
        await backend.install(udid, String(args.appPath));
        return { content: [{ type: 'text', text: `Installed ${args.appPath} onto ${udid}.` }] };
      }

      if (action === 'launch') {
        if (!args.bundleId) throw new Error('bundleId is required for action="launch".');
        const res = await backend.launch(udid, String(args.bundleId));
        const dev = manager.getActiveDevice();
        const dims = dev ? `${dev.screenPoints.width}x${dev.screenPoints.height} pt` : 'unknown pt';
        return {
          content: [
            {
              type: 'text',
              text: `Launched ${args.bundleId} (pid=${res.pid ?? 'unknown'}) on ${udid} (${dims}).`,
            },
          ],
          structuredContent: { udid, bundleId: args.bundleId, pid: res.pid, screenPoints: dev?.screenPoints },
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
      const udid = await requireActiveUdid(args.udid);
      const tree = await manager.getBackend().describeUi(udid);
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
        maxDepth: args.maxDepth ? Number(args.maxDepth) : undefined,
        maxChars: args.maxChars ? Number(args.maxChars) : undefined,
      });

      const dev = manager.getActiveDevice();
      const header = dev
        ? `# ${dev.name} (${dev.screenPoints.width}x${dev.screenPoints.height} pt, ${dev.orientation}) — ${formatted.nodeCount} nodes\n`
        : '';

      return {
        content: [{ type: 'text', text: `${header}${formatted.text}` }],
        structuredContent: formatted,
      };
    }

    // 3. Model Tool: sim_interact
    if (name === 'sim_interact') {
      const udid = await requireActiveUdid(args.udid);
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
          const tree = await backend.describeUi(udid);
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
        await backend.tap(udid, tx, ty);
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
        await backend.swipe(
          udid,
          Number(args.fromX),
          Number(args.fromY),
          Number(args.toX),
          Number(args.toY),
          args.durationMs ? Number(args.durationMs) : 250,
        );
        return {
          content: [
            {
              type: 'text',
              text: `Swiped (${args.fromX},${args.fromY}) -> (${args.toX},${args.toY}) pt.`,
            },
          ],
        };
      }

      if (action === 'type') {
        await backend.typeText(udid, String(args.text ?? ''));
        return { content: [{ type: 'text', text: `Typed ${String(args.text ?? '').length} characters.` }] };
      }

      if (action === 'key') {
        await backend.pressKey(udid, String(args.key ?? ''));
        return { content: [{ type: 'text', text: `Pressed key "${args.key}".` }] };
      }

      if (action === 'button') {
        const btn = String(args.button || 'home') as HardwareButton;
        await backend.pressButton(udid, btn);
        return { content: [{ type: 'text', text: `Pressed hardware button "${btn}".` }] };
      }

      if (action === 'rotate') {
        const dev = manager.getActiveDevice();
        const next: Orientation =
          args.orientation === 'landscape' || args.orientation === 'portrait'
            ? args.orientation
            : dev?.orientation === 'landscape'
              ? 'portrait'
              : 'landscape';
        await backend.setOrientation?.(udid, next);
        await manager.refreshDevices();
        hub.broadcastJson({ type: 'state_changed' });
        return { content: [{ type: 'text', text: `Rotated simulator to ${next}.` }] };
      }

      throw new Error(`Unsupported sim_interact action: ${action}`);
    }

    // 4. Model Tool: sim_capture
    if (name === 'sim_capture') {
      const udid = await requireActiveUdid(args.udid);
      const action = String(args.action || 'screenshot');

      if (action === 'logs') {
        const entries = manager.getBackend().getRecentLogs(udid, {
          processFilter: args.processFilter ? String(args.processFilter) : undefined,
          limit: args.limit ? Number(args.limit) : 80,
        });
        const text =
          entries.length > 0
            ? entries.map((e) => `${e.ts} [${e.level}] ${e.process}: ${e.message}`).join('\n')
            : '(no recent logs matching filter)';
        return { content: [{ type: 'text', text }], structuredContent: { count: entries.length, entries } };
      }

      const frame = await manager.getBackend().screenshot(udid);
      const artifact = store.saveArtifact('screenshots', frame.data, frame.mimeType);
      return {
        content: [
          { type: 'text', text: `Captured screenshot (${frame.mimeType}, ${frame.data.length} bytes) -> ${artifact.uri}` },
          { type: 'image', data: frame.data.toString('base64'), mimeType: frame.mimeType },
        ],
        structuredContent: { uri: artifact.uri, mimeType: frame.mimeType, bytes: frame.data.length },
      };
    }

    // --- App-Only Tools ---
    if (name === 'app_state') {
      const snapshot = await buildSnapshot(Boolean(args.refreshEnv));
      return { content: [{ type: 'text', text: 'ok' }], structuredContent: snapshot };
    }

    if (name === 'app_select_device') {
      const udid = String(args.udid);
      manager.setActiveUdid(udid);
      store.savePrefs({ lastUdid: udid });
      if (args.boot) {
        await manager.getBackend().boot(udid);
      }
      hub.restartStream();
      const snapshot = await buildSnapshot();
      return { content: [{ type: 'text', text: 'ok' }], structuredContent: snapshot };
    }

    if (name === 'app_toggle_demo') {
      const enabled = Boolean(args.enabled);
      manager.setDemoMode(enabled);
      store.savePrefs({ demoMode: enabled });
      const snapshot = await buildSnapshot();
      hub.restartStream();
      return { content: [{ type: 'text', text: 'ok' }], structuredContent: snapshot };
    }

    if (name === 'app_next_frame') {
      const udid = manager.getActiveUdid();
      if (!udid) return { content: [{ type: 'text', text: 'no-device' }], structuredContent: { ok: false } };
      const frame = await manager.getBackend().screenshot(udid);
      return {
        content: [{ type: 'text', text: `frame-${frame.seq}` }],
        structuredContent: {
          ok: true,
          seq: frame.seq,
          mimeType: frame.mimeType,
          dataBase64: frame.data.toString('base64'),
        },
      };
    }

    if (name === 'app_inspect_point') {
      const udid = await requireActiveUdid();
      const tree = await manager.getBackend().describeUi(udid);
      if (args.all) {
        return { content: [{ type: 'text', text: 'ok' }], structuredContent: { tree } };
      }
      const node = hitTestAxNode(tree, Number(args.x ?? 0), Number(args.y ?? 0));
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: { node, compact: node ? formatAxTree(node, { maxDepth: 2 }).text : null },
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

    if (name === 'app_control') {
      const action = String(args.action);
      const payload = (args.payload ?? {}) as Record<string, any>;

      if (action === 'save_prefs') {
        const prefs = store.savePrefs(payload);
        return { content: [{ type: 'text', text: 'ok' }], structuredContent: { prefs } };
      }

      const udid = await requireActiveUdid();
      const backend = manager.getBackend();

      if (action === 'rotate') {
        const dev = manager.getActiveDevice();
        const next: Orientation = dev?.orientation === 'landscape' ? 'portrait' : 'landscape';
        manager.coordinator.recordHumanStep({ kind: 'rotate', summary: `Rotated to ${next}` });
        await backend.setOrientation?.(udid, next);
      } else if (action === 'appearance') {
        const appearance = (payload.appearance === 'light' ? 'light' : 'dark') as Appearance;
        await backend.setAppearance(udid, appearance);
      } else if (action === 'status_bar') {
        await backend.setStatusBar(udid, payload as StatusBarOptions);
      } else if (action === 'shutdown') {
        await backend.shutdown(udid);
        hub.restartStream();
      } else if (action === 'button') {
        const btn = String(payload.button || 'home') as HardwareButton;
        manager.coordinator.recordHumanStep({ kind: 'button', summary: `Pressed ${btn}` });
        await backend.pressButton(udid, btn);
      } else if (action === 'open_url' && payload.url) {
        await backend.openUrl(udid, String(payload.url));
      }

      const snapshot = await buildSnapshot();
      return { content: [{ type: 'text', text: 'ok' }], structuredContent: snapshot };
    }

    if (name === 'app_logs') {
      const udid = manager.getActiveUdid();
      const entries = udid
        ? manager.getBackend().getRecentLogs(udid, {
            processFilter: args.processFilter ? String(args.processFilter) : undefined,
            limit: args.limit ? Number(args.limit) : 100,
          })
        : [];
      return { content: [{ type: 'text', text: 'ok' }], structuredContent: { entries } };
    }

    throw new Error(`Unknown tool: ${name}`);
  });

  return server;
}
