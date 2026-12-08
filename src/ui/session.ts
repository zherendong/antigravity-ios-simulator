// The server's state as the pane last applied it, and the requests that read or change it.

import type { PrivateAppSnapshot } from '../shared/types.js';
import { showToast } from './dom.js';
import { app } from './host.js';
import { displayedFrameUdid } from './frames.js';
import { applySnapshot } from './main.js';

export let snapshot: PrivateAppSnapshot | null = null;

let pollEnvTimer: number | null = null;

export function setSnapshot(next: PrivateAppSnapshot) {
  snapshot = next;
}

export function ensureEnvPolling() {
  if (pollEnvTimer) return;
  pollEnvTimer = window.setInterval(() => {
    if (!document.hidden && snapshot && !snapshot.demoMode && snapshot.env.state !== 'ready') {
      void refreshState(true);
    }
  }, 3000);
}

export function stopEnvPolling() {
  if (pollEnvTimer) {
    window.clearInterval(pollEnvTimer);
    pollEnvTimer = null;
  }
}

/** The version of the server's state last shown (see PublicAppSnapshot.stateVersion). */
let shownVersion = 0;

/**
 * Shows a state from the server: pushed over the WebSocket as it changes, or in the answer to a request. One no newer
 * than the state shown is dropped (a slow answer must not undo a newer state, such as a device just picked).
 */
export function applyServerState(next: PrivateAppSnapshot) {
  if (next.stateVersion <= shownVersion) return;
  shownVersion = next.stateVersion;
  applySnapshot(next);
}

/** Shows a state the pane expects before the server confirms it (the server's next state replaces it). */
export function showExpectedState(next: PrivateAppSnapshot) {
  applySnapshot(next);
}

/** The refresh being made, and one more asked for meanwhile (it runs once this one ends, with everything asked for). */
let refreshRunning: Promise<void> | null = null;

let refreshQueued: { refreshEnv: boolean; remeasureScreen: boolean; done: Promise<void> } | null = null;

/** Reads the server's state: one read at a time, asks made meanwhile merged into a single read after it. */
export function refreshState(refreshEnv: boolean, remeasureScreen = false): Promise<void> {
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
  const run = (async () => {
    const res: any = await app.callServerTool({ name: 'app_state', arguments: { refreshEnv, remeasureScreen } });
    if (res?.structuredContent) applyServerState(res.structuredContent as PrivateAppSnapshot);
  })();
  refreshRunning = run;
  return run.finally(() => {
    if (refreshRunning === run) refreshRunning = null;
  });
}

export async function toggleDemoMode(enabled: boolean) {
  const res: any = await app.callServerTool({ name: 'app_toggle_demo', arguments: { enabled } });
  if (res?.structuredContent) {
    applyServerState(res.structuredContent as PrivateAppSnapshot);
    showToast(enabled ? 'Demo Mode enabled' : 'Returned to live macOS environment');
  }
}

export async function runControl(action: string, payload?: Record<string, unknown>) {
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
    const res: any = await app.callServerTool({ name: 'app_control', arguments: args });
    if (res?.isError) {
      const msg = res?.content?.[0]?.text || `Action "${action}" failed`;
      showToast(msg);
      return null;
    }
    if (res?.structuredContent && res.structuredContent.env) {
      applyServerState(res.structuredContent as PrivateAppSnapshot);
    }
    return res?.structuredContent ?? null;
  } catch (err: any) {
    showToast(String(err?.message || err));
    return null;
  }
}
