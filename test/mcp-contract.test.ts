import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { BackendManager } from '../src/driver/manager.js';
import { PluginStore } from '../src/server/store.js';
import { APP_URI, createIosSimulatorMcpServer, STATE_URI } from '../src/server/tools.js';
import { SimulatorWsHub } from '../src/server/ws-hub.js';

describe('MCP server contract (MockBackend)', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  it('exposes 4 model tools, serves ui:// & sim:// resources, and executes tap/inspect loop', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sim-mcp-test-'));
    const fakeHtml = path.join(tmpDir, 'app.html');
    fs.writeFileSync(fakeHtml, '<!doctype html><html><body>ok</body></html>', 'utf8');

    const store = new PluginStore(tmpDir);
    const manager = new BackendManager(true); // Demo/Mock mode
    const hub = new SimulatorWsHub(manager);
    const server = createIosSimulatorMcpServer({ manager, store, hub, htmlPath: fakeHtml });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '0.1.0' });

    await server.connect(serverTransport);
    await client.connect(clientTransport);

    cleanups.push(() => {
      hub.close();
      manager.dispose();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    // 1. Check tool surface
    const toolsRes = await client.listTools();
    const modelTools = toolsRes.tools.filter((t) => !(t._meta as any)?.ui?.visibility?.includes('app'));
    expect(modelTools.map((t) => t.name).sort()).toEqual([
      'sim_capture',
      'sim_device',
      'sim_inspect',
      'sim_interact',
    ]);

    // 2. Open panel with empty {} (simulates "+" menu manual launch)
    const openRes = await client.callTool({ name: 'sim_device', arguments: {} });
    expect((openRes.structuredContent as any).demoMode).toBe(true);
    expect((openRes.structuredContent as any).activeDevice.screenPoints).toEqual({
      width: 393,
      height: 852,
      scale: 3,
    });

    // 3. Inspect UI tree -> tap Increment Counter by identifier -> inspect updated counter
    const before = await client.callTool({ name: 'sim_inspect', arguments: { mode: 'tree' } });
    const beforeText = (before.content as any)[0].text as string;
    expect(beforeText).toContain('Increment Counter (0)');

    await client.callTool({ name: 'sim_interact', arguments: { action: 'tap', identifier: 'increment_btn' } });

    const after = await client.callTool({ name: 'sim_inspect', arguments: { mode: 'tree' } });
    const afterText = (after.content as any)[0].text as string;
    expect(afterText).toContain('Increment Counter (1)');

    // 4. Read ui:// HTML and sim://state resources
    const uiRes = await client.readResource({ uri: APP_URI });
    expect(uiRes.contents[0].mimeType).toBe('text/html;profile=mcp-app');

    const stateRes = await client.readResource({ uri: STATE_URI });
    expect(JSON.parse((stateRes.contents[0] as any).text).demoMode).toBe(true);

    // 5. Capture screenshot and read cached sim:// resource
    const shotRes = await client.callTool({ name: 'sim_capture', arguments: { action: 'screenshot' } });
    const shotUri = (shotRes.structuredContent as any).uri as string;
    expect(shotUri).toMatch(/^sim:\/\/screenshots\//);
    const savedShot = await client.readResource({ uri: shotUri });
    expect((savedShot.contents[0] as any).blob.length).toBeGreaterThan(100);
  });
});
