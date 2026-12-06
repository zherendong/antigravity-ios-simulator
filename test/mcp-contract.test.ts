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

  it('exposes 4 model tools, redacts WS token from model results, validates UDIDs, and supports landscape & fallback input', async () => {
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

    // 1. Check tool surface & supported hardware buttons
    const toolsRes = await client.listTools();
    const modelTools = toolsRes.tools.filter((t) => !(t._meta as any)?.ui?.visibility?.includes('app'));
    expect(modelTools.map((t) => t.name).sort()).toEqual([
      'sim_capture',
      'sim_device',
      'sim_inspect',
      'sim_interact',
    ]);
    const interactTool = modelTools.find((t) => t.name === 'sim_interact')!;
    expect((interactTool.inputSchema as any).properties.button.enum).toEqual(['home', 'lock', 'siri']);

    // 2. Open panel with empty {} -> returns public snapshot WITHOUT wsUrl token
    const openRes = await client.callTool({ name: 'sim_device', arguments: {} });
    const openSc = openRes.structuredContent as any;
    expect(openSc.demoMode).toBe(true);
    expect(openSc.wsUrl).toBeUndefined();
    expect(openSc.activeDevice.screenPoints).toEqual({ width: 393, height: 852, scale: 3 });

    // 3. Reject wildcard UDID ("all") on lifecycle actions
    await expect(
      client.callTool({ name: 'sim_device', arguments: { action: 'shutdown', udid: 'all' } }),
    ).rejects.toThrow(/Unknown or non-specific simulator UDID/);

    // 4. Inspect UI tree -> tap Increment Counter -> rotate to landscape -> tap Reset in landscape
    const before = await client.callTool({ name: 'sim_inspect', arguments: { mode: 'tree' } });
    expect((before.content as any)[0].text).toContain('Increment Counter (0)');

    await client.callTool({ name: 'sim_interact', arguments: { action: 'tap', identifier: 'increment_btn' } });
    const afterInc = await client.callTool({ name: 'sim_inspect', arguments: { mode: 'tree' } });
    expect((afterInc.content as any)[0].text).toContain('Increment Counter (1)');

    await client.callTool({ name: 'sim_interact', arguments: { action: 'rotate', orientation: 'landscape' } });
    const landTree = await client.callTool({ name: 'sim_inspect', arguments: { mode: 'tree' } });
    // In landscape (852x393), reset_btn must have y < 393 and be tappable!
    expect((landTree.content as any)[0].text).toContain('id="reset_btn"');
    await client.callTool({ name: 'sim_interact', arguments: { action: 'tap', identifier: 'reset_btn' } });
    const afterReset = await client.callTool({ name: 'sim_inspect', arguments: { mode: 'tree' } });
    expect((afterReset.content as any)[0].text).toContain('Increment Counter (0)');

    // 5. App-only manual input fallback works without WS and records human step
    await client.callTool({ name: 'app_interact', arguments: { type: 'type', text: '!' } });
    const stepsRes = await client.callTool({ name: 'sim_device', arguments: { action: 'recent_user_actions' } });
    expect((stepsRes.structuredContent as any).steps.length).toBeGreaterThanOrEqual(1);

    // 6. Immutable log snapshot saved and readable via sim://logs/<id>.txt
    const savedLogs = await client.callTool({ name: 'app_save_logs', arguments: { text: 'line-a\nline-b' } });
    const logUri = (savedLogs.structuredContent as any).uri as string;
    expect(logUri).toMatch(/^sim:\/\/logs\//);
    const readLogs = await client.readResource({ uri: logUri });
    expect((readLogs.contents[0] as any).text).toBe('line-a\nline-b');

    // 7. Read ui:// HTML, sim://state, and cached screenshot resource
    const uiRes = await client.readResource({ uri: APP_URI });
    expect(uiRes.contents[0].mimeType).toBe('text/html;profile=mcp-app');

    const stateRes = await client.readResource({ uri: STATE_URI });
    expect(JSON.parse((stateRes.contents[0] as any).text).demoMode).toBe(true);

    const shotRes = await client.callTool({ name: 'sim_capture', arguments: { action: 'screenshot' } });
    const shotUri = (shotRes.structuredContent as any).uri as string;
    const savedShot = await client.readResource({ uri: shotUri });
    expect((savedShot.contents[0] as any).blob.length).toBeGreaterThan(100);
  });
});
