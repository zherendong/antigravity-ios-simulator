// The log drawer.

import type { LogEntry } from '../shared/types.js';
import { $, escapeHtml, showToast } from './dom.js';
import { app } from './host.js';
import { runControl, snapshot } from './session.js';

/** Recent log lines of the active simulator: all of them, and those from installed apps kept apart. */
let logs: LogEntry[] = [];

let appLogs: LogEntry[] = [];

/** The drawer shows iOS system processes too, not only apps installed on the simulator. */
export let showSystemLogs = false;

const APP_LOG_LIMIT = 500;

const ALL_LOG_LIMIT = 1000;

export let logsUdid: string | null = null;

let logsRequestSeq = 0;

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
export function resetLogs() {
  setLogs([]);
  logsUdid = null;
  logsRequestSeq++;
  renderLogs();
}

export function setShowSystemLogs(show: boolean) {
  showSystemLogs = show;
  $<HTMLInputElement>('log-show-system').checked = show;
}

function setLogs(entries: LogEntry[]) {
  logs = entries.slice(-ALL_LOG_LIMIT);
  appLogs = entries.filter((e) => e.source === 'app').slice(-APP_LOG_LIMIT);
}

/** New log lines of a simulator: kept, and drawn once for the batch while the drawer is open. */
export function appendLogs(udid: string, entries: LogEntry[]) {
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

export function renderLogs() {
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

export async function loadInitialLogs() {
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

/** Wires the log drawer's filter and buttons. The pane's entry calls this once at start. */
export function installLogDrawer() {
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
}
