import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { BackendManager } from '../driver/manager.js';
import { prepareNativeHelpers } from '../driver/native-helpers.js';
import { readDeviceTypes } from '../driver/sim-ax.js';
import { SimulatorClaims } from '../driver/simulator-claim.js';
import { PluginStore } from './store.js';
import { createIosSimulatorMcpServer } from './tools.js';
import { SimulatorWsHub } from './ws-hub.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const htmlPath = path.resolve(__dirname, '..', 'ui', 'app.html');
const dataDirArg = process.argv.find((a) => a.startsWith('--data-dir='))?.slice('--data-dir='.length);

function readBuildInfo(): { version: string; buildId: string } | undefined {
  try {
    const info = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'build-info.json'), 'utf8'));
    return typeof info.version === 'string' && typeof info.buildId === 'string' ? info : undefined;
  } catch {
    return undefined;  // running from sources
  }
}

const store = new PluginStore(dataDirArg);
const prefs = store.loadPrefs();
const manager = new BackendManager(process.env.SIM_MOCK === '1' || Boolean(prefs.demoMode));
manager.setPreferredUdid(prefs.lastUdid);
const hub = new SimulatorWsHub(manager, { claims: new SimulatorClaims() });
hub.setLogScope(prefs.showSystemLogs === true);
manager.setAppAccessibilityWaker((udid) => hub.enableAppAccessibility(udid));
manager.setFrameCacheDir(path.join(store.dataDir, 'frames'));
manager.onChange(() => hub.publishState());  // panes get the state as it changes

// Keep stdio MCP available even if the host denies listening loopback sockets
try {
  const port = await hub.start(prefs.hubPort);
  if (port !== prefs.hubPort) store.savePrefs({ hubPort: port });
} catch (err) {
  console.error('[antigravity-ios-simulator] Loopback WS hub unavailable, using MCP polling fallback:', err);
}

const server = createIosSimulatorMcpServer({
  manager,
  store,
  hub,
  htmlPath,
  build: readBuildInfo(),
});

// Compile the native helpers (first start of a plugin version only); until then video, input and the element tree
// use their fallbacks, then the streams restart on the native helpers and panes reload what the plugin can do.
void prepareNativeHelpers(store.dataDir).then(async (helpers) => {
  for (const error of helpers.errors) console.error(`[antigravity-ios-simulator] Native helper unavailable: ${error}`);
  if (helpers.simAx) {
    try {
      manager.setDeviceTypes(await readDeviceTypes(helpers.simAx, manager.getEnv().developerDir));
    } catch (err: any) {
      console.error(`[antigravity-ios-simulator] Could not read the simulator models' screens: ${err?.message || err}`);
    }
  }
  manager.setNativeHelpers(helpers);
  if (helpers.simStream || helpers.simInput) hub.restartStream();
});

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  hub.close();  // stops the native helpers and closes pane connections
  await manager.shutdown();  // waits for `axe serve` to exit, so a replacement server never overlaps it
  process.exit(0);
}

process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
process.stdin.on('end', () => void shutdown());

const transport = new StdioServerTransport();
await server.connect(transport);
