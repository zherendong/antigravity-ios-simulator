import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { BackendManager } from '../driver/manager.js';
import { PluginStore } from './store.js';
import { createIosSimulatorMcpServer } from './tools.js';
import { SimulatorWsHub } from './ws-hub.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const htmlPath = path.resolve(__dirname, '..', 'ui', 'app.html');
const dataDirArg = process.argv.find((a) => a.startsWith('--data-dir='))?.slice('--data-dir='.length);

const store = new PluginStore(dataDirArg);
const prefs = store.loadPrefs();
const manager = new BackendManager(process.env.SIM_MOCK === '1' || Boolean(prefs.demoMode));
const hub = new SimulatorWsHub(manager);

// Keep stdio MCP available even if the host denies listening loopback sockets
try {
  await hub.start();
} catch (err) {
  console.error('[antigravity-ios-simulator] Loopback WS hub unavailable, using MCP polling fallback:', err);
}

const server = createIosSimulatorMcpServer({
  manager,
  store,
  hub,
  htmlPath,
});

function shutdown() {
  hub.close();
  manager.dispose();
  process.exit(0);
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
process.stdin.on('end', shutdown);

const transport = new StdioServerTransport();
await server.connect(transport);
