import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { EXTENSION_ID, RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server';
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

  async function mountPair(withUiCapability: boolean) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sim-mcp-test-'));
    const fakeHtml = path.join(tmpDir, 'app.html');
    fs.writeFileSync(fakeHtml, '<!doctype html><html><body>ok</body></html>', 'utf8');

    const store = new PluginStore(tmpDir);
    const manager = new BackendManager(true);
    const hub = new SimulatorWsHub(manager);
    const server = createIosSimulatorMcpServer({ manager, store, hub, htmlPath: fakeHtml });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client(
      { name: 'test-client', version: '0.1.0' },
      withUiCapability
        ? ({
            capabilities: {
              extensions: {
                [EXTENSION_ID]: { mimeTypes: [RESOURCE_MIME_TYPE] },
              },
            },
          } as any)
        : undefined,
    );

    await server.connect(serverTransport);
    await client.connect(clientTransport);

    cleanups.push(() => {
      hub.close();
      manager.dispose();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    return { client, manager };
  }

  it('hides and blocks app_* tools on plain MCP clients that did not negotiate MCP Apps UI', async () => {
    const { client } = await mountPair(false);

    const toolsRes = await client.listTools();
    expect(toolsRes.tools.map((t) => t.name).sort()).toEqual([
      'sim_capture',
      'sim_device',
      'sim_inspect',
      'sim_interact',
    ]);

    await expect(client.callTool({ name: 'app_state', arguments: {} })).rejects.toThrow(/app-only/);
    await expect(
      client.callTool({
        name: 'app_interact',
        arguments: { expectedUdid: 'MOCK-IPHONE-16-PRO-0001', type: 'tap', x: 10, y: 10 },
      }),
    ).rejects.toThrow(/app-only/);
  });

  it('exposes app_* tools on MCP Apps hosts, enforces expectedUdid, honors maxDepth=0, and supports landscape', async () => {
    const { client } = await mountPair(true);

    const toolsRes = await client.listTools();
    const modelTools = toolsRes.tools.filter((t) => !(t._meta as any)?.ui?.visibility?.includes('app'));
    expect(modelTools.map((t) => t.name).sort()).toEqual([
      'sim_capture',
      'sim_device',
      'sim_inspect',
      'sim_interact',
    ]);
    expect(toolsRes.tools.some((t) => t.name === 'app_state')).toBe(true);

    // Open panel -> public snapshot omits wsUrl
    const openRes = await client.callTool({ name: 'sim_device', arguments: {} });
    const openSc = openRes.structuredContent as any;
    expect(openSc.demoMode).toBe(true);
    expect(openSc.wsUrl).toBeUndefined();
    const activeUdid = openSc.activeUdid as string;

    // Reject wildcard UDID ("all")
    await expect(
      client.callTool({ name: 'sim_device', arguments: { action: 'shutdown', udid: 'all' } }),
    ).rejects.toThrow(/Unknown or non-specific simulator UDID/);

    // Honor maxDepth=0 (root node only, depthPruned=true)
    const rootOnly = await client.callTool({ name: 'sim_inspect', arguments: { mode: 'tree', maxDepth: 0 } });
    expect((rootOnly.structuredContent as any).nodeCount).toBe(1);
    expect((rootOnly.structuredContent as any).depthPruned).toBe(true);

    // Tap Increment -> rotate to landscape -> tap Reset in landscape
    await client.callTool({ name: 'sim_interact', arguments: { action: 'tap', identifier: 'increment_btn' } });
    await client.callTool({ name: 'sim_interact', arguments: { action: 'rotate', orientation: 'landscape' } });
    await client.callTool({ name: 'sim_interact', arguments: { action: 'tap', identifier: 'reset_btn' } });
    const afterReset = await client.callTool({ name: 'sim_inspect', arguments: { mode: 'tree' } });
    expect((afterReset.content as any)[0].text).toContain('Increment Counter (0)');

    // app_interact and app_control reject stale UDID and accept matching UDID
    await expect(
      client.callTool({
        name: 'app_interact',
        arguments: { expectedUdid: 'STALE-UDID', type: 'type', text: 'x' },
      }),
    ).rejects.toThrow(/Stale manual input ignored/);

    await expect(
      client.callTool({
        name: 'app_control',
        arguments: { action: 'shutdown', expectedUdid: 'STALE-UDID' },
      }),
    ).rejects.toThrow(/Stale toolbar action/);

    // sim_capture(logs, limit=0) returns empty list rather than all entries
    const zeroLogs = await client.callTool({ name: 'sim_capture', arguments: { action: 'logs', limit: 0 } });
    expect((zeroLogs.structuredContent as any).count).toBe(0);

    await client.callTool({
      name: 'app_interact',
      arguments: { expectedUdid: activeUdid, type: 'type', text: '!' },
    });
    const stepsRes = await client.callTool({ name: 'sim_device', arguments: { action: 'recent_user_actions' } });
    expect((stepsRes.structuredContent as any).steps.length).toBeGreaterThanOrEqual(1);

    // app_logs returns udid-tagged entries & app_save_logs persists immutable snapshot
    const appLogsRes = await client.callTool({ name: 'app_logs', arguments: { limit: 10 } });
    expect((appLogsRes.structuredContent as any).udid).toBe(activeUdid);

    // app_inspect_point validates expectedUdid and returns full tree when all=true
    const inspectAll = await client.callTool({
      name: 'app_inspect_point',
      arguments: { all: true, expectedUdid: activeUdid },
    });
    expect((inspectAll.structuredContent as any).udid).toBe(activeUdid);
    expect((inspectAll.structuredContent as any).tree?.type).toBe('Application');

    await expect(
      client.callTool({
        name: 'app_inspect_point',
        arguments: { all: true, expectedUdid: 'STALE-UDID' },
      }),
    ).rejects.toThrow(/Stale inspect request/i);

    const savedLogs = await client.callTool({ name: 'app_save_logs', arguments: { text: 'line-a\nline-b' } });
    const logUri = (savedLogs.structuredContent as any).uri as string;
    const readLogs = await client.readResource({ uri: logUri });
    expect((readLogs.contents[0] as any).text).toBe('line-a\nline-b');

    // ui://, sim://state, and screenshot resource
    const uiRes = await client.readResource({ uri: APP_URI });
    expect(uiRes.contents[0].mimeType).toBe(RESOURCE_MIME_TYPE);

    const stateRes = await client.readResource({ uri: STATE_URI });
    expect(JSON.parse((stateRes.contents[0] as any).text).demoMode).toBe(true);

    const shotRes = await client.callTool({ name: 'sim_capture', arguments: { action: 'screenshot' } });
    const shotUri = (shotRes.structuredContent as any).uri as string;
    const savedShot = await client.readResource({ uri: shotUri });
    expect((savedShot.contents[0] as any).blob.length).toBeGreaterThan(100);
  });
});
