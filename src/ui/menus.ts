// The toolbar and its menus, the banners, and the buttons under the device.

import type { PrivateAppSnapshot, DeviceInfo } from '../shared/types.js';
import { $, escapeHtml, showToast } from './dom.js';
import { app } from './host.js';
import { applySnapshotFrom, refreshState, runControl, snapshot, takeSnapshotTicket, toggleDemoMode } from './session.js';
import { setDisplayedFrameUdid } from './frames.js';
import { sendManualInput } from './transport.js';
import { applyZoom, layoutDeviceFrame, rotateDevice, setShowBezel, setZoom, showBezel, zoomFactor } from './layout.js';
import { FOLD_BUTTONS, foldDevice } from './fold.js';
import { attachScreenshotOrAnnotation, setUiMode, uiMode, updateBezelTouchable } from './inspect.js';
import { loadInitialLogs, renderLogs } from './logs.js';

export let updateBannerDismissed = false;

export let axeBannerDismissed = false;

/** The simulator list: booted ones first, iPhones before iPads, the active one checked. */
export function renderDeviceMenu(next: PrivateAppSnapshot) {
  const active = next.devices.find((d) => d.udid === next.activeUdid);
  $('device-picker-label').textContent = active
    ? `${active.name} · ${active.runtime}${active.state === 'Booting' ? ' (booting…)' : ''}`
    : 'Choose simulator';
  const byFamily = (a: DeviceInfo, b: DeviceInfo) =>
    Number(a.family === 'ipad') - Number(b.family === 'ipad') || a.name.localeCompare(b.name, undefined, { numeric: true });
  const running = next.devices.filter((d) => d.state === 'Booted' || d.state === 'Booting').sort(byFamily);
  const others = next.devices.filter((d) => d.state !== 'Booted' && d.state !== 'Booting').sort(byFamily);
  const item = (d: DeviceInfo) =>
    `<button class="device" data-udid="${escapeHtml(d.udid)}"><span class="check">${d.udid === next.activeUdid ? '✓' : ''}</span>` +
    `<span class="name">${escapeHtml(d.name)}${d.state === 'Booting' ? ' (booting…)' : ''}</span><span class="runtime">${escapeHtml(d.runtime)}</span></button>`;
  $('device-menu').innerHTML =
    next.devices.length === 0
      ? '<div class="empty">No iPhone or iPad simulators</div>'
      : (running.length ? `<div class="group">Booted <span class="dot"></span></div>${running.map(item).join('')}` : '') +
        (running.length && others.length ? '<div class="sep"></div>' : '') +
        (others.length ? `<div class="group">Available (will boot)</div>${others.map(item).join('')}` : '');
}

async function selectDevice(udid: string) {
  if (!udid || udid === snapshot?.activeUdid) return;
  setDisplayedFrameUdid(null);  // Immediately gate input until new simulator boots & emits a frame
  // Show the chosen device's frame now; the server's answer follows.
  const found = snapshot?.devices.find((d) => d.udid === udid);
  if (snapshot && found) {
    const chosen = found.state === 'Shutdown' ? { ...found, state: 'Booting' } : found;
    const devices = snapshot.devices.map((d) => (d.udid === udid ? chosen : d));
    applySnapshotFrom(takeSnapshotTicket(), { ...snapshot, devices, activeUdid: udid, activeDevice: chosen });
  }
  try {
    const ticket = takeSnapshotTicket();
    const res: any = await app.callServerTool({ name: 'app_select_device', arguments: { udid, boot: true } });
    if (res?.structuredContent) applySnapshotFrom(ticket, res.structuredContent as PrivateAppSnapshot);
  } catch (err: any) {
    showToast(String(err?.message || err));
  }
}

/** Wires the toolbar and its menus, the banners, and the buttons under the device. The pane's entry calls this once at start. */
export function installMenus() {
  document.querySelectorAll<HTMLButtonElement>('[data-menu]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = btn.dataset.menu!;
      document.querySelectorAll('.dropdown').forEach((d) => {
        if (d.id !== id) d.classList.remove('open');
      });
      $(id).classList.toggle('open');
    });
  });

  document.addEventListener('click', () => {
    document.querySelectorAll('.dropdown').forEach((d) => d.classList.remove('open'));
  });

  document.querySelectorAll<HTMLButtonElement>('[data-act]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const act = btn.dataset.act!;
      if (act === 'appearance-dark' || act === 'appearance-light') {
        const appearance = act === 'appearance-dark' ? 'dark' : 'light';
        const ok = await runControl('appearance', { appearance });
        if (ok) showToast(`Appearance set to ${appearance}`);
      } else if (act === 'statusbar-clean') {
        const ok = await runControl('status_bar', { time: '9:41', batteryLevel: 100, batteryState: 'charged', wifiBars: 3 });
        if (ok) showToast('Status bar set to 9:41');
      } else if (act === 'rotate-left' || act === 'rotate-right') {
        rotateDevice(act === 'rotate-left' ? 'left' : 'right');
      } else if (act === 'shutdown') {
        const ok = await runControl('shutdown');
        if (ok) showToast('Simulator shut down');
      } else if (act === 'toggle-demo') {
        await toggleDemoMode(!snapshot?.demoMode);
      } else if (act === 'zoom-fit') {
        setZoom('fit');
      } else if (act === 'zoom-100') {
        setZoom(1);
      } else if (act === 'toggle-bezel') {
        setShowBezel(!showBezel);
        $('bezel').classList.toggle('frameless', !showBezel);
        layoutDeviceFrame();
        updateBezelTouchable();
        applyZoom();
        await runControl('save_prefs', { showBezel });
      } else if (act === 'toggle-logs') {
        $('log-drawer').classList.toggle('open');
        $('pill-logs').classList.toggle('active', $('log-drawer').classList.contains('open'));
        renderLogs();
      } else if (act === 'copy-state') {
        const sanitized = snapshot
          ? {
              env: snapshot.env,
              capabilities: snapshot.capabilities,
              demoMode: snapshot.demoMode,
              devices: snapshot.devices,
              activeUdid: snapshot.activeUdid,
              activeDevice: snapshot.activeDevice,
              prefs: snapshot.prefs,
            }
          : null;
        await navigator.clipboard.writeText(JSON.stringify(sanitized, null, 2));
        showToast('State JSON copied (credentials redacted)');
      } else if (act === 'attach-state') {
        await app.updateModelContext({
          content: [
            { type: 'text', text: `[iOS Simulator] Attached current state (${snapshot?.activeDevice?.name || 'none'})` },
            { type: 'resource_link', uri: 'sim://state', name: 'simulator-state.json', mimeType: 'application/json' },
          ] as any,
        });
        showToast('Simulator state pill attached');
      }
    });
  });

  $('device-menu').addEventListener('click', (e) => {
    const button = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-udid]');
    if (!button) return;
    $('device-menu').classList.remove('open');
    void selectDevice(button.dataset.udid!);
  });

  // Opening the list shows the current simulator; Escape closes it.
  $('device-picker').addEventListener('click', () => {
    requestAnimationFrame(() => $('device-menu').querySelector('button.device .check:not(:empty)')?.parentElement?.scrollIntoView({ block: 'nearest' }));
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') $('device-menu').classList.remove('open');
  });

  $('btn-boot').addEventListener('click', async () => {
    const button = $<HTMLButtonElement>('btn-boot');
    if (!snapshot?.activeUdid || button.disabled) return;
    button.disabled = true;  // the server reports the device as Booting until it is up
    button.textContent = 'Booting…';
    setDisplayedFrameUdid(null);
    try {
      const ticket = takeSnapshotTicket();
      const res: any = await app.callServerTool({
        name: 'app_select_device',
        arguments: { udid: snapshot.activeUdid, boot: true },
      });
      if (res?.structuredContent) applySnapshotFrom(ticket, res.structuredContent as PrivateAppSnapshot);
    } catch (err: any) {
      showToast(String(err?.message || err));
      button.disabled = false;
      button.textContent = 'Boot';
    }
  });

  $('btn-zoom-out').addEventListener('click', () => {
    setZoom(+(Math.max(0.5, (typeof zoomFactor === 'number' ? zoomFactor : 0.85) - 0.15)).toFixed(2));
  });

  $('btn-zoom-in').addEventListener('click', () => {
    setZoom(+(Math.min(1.6, (typeof zoomFactor === 'number' ? zoomFactor : 0.85) + 0.15)).toFixed(2));
  });

  $('btn-zoom-fit').addEventListener('click', () => setZoom('fit'));

  $('btn-zoom-100').addEventListener('click', () => setZoom(1));

  $('btn-exit-demo').addEventListener('click', () => void toggleDemoMode(false));

  $('axe-banner-copy').addEventListener('click', async () => {
    const cmd = $('axe-banner-copy').dataset.copy || 'brew install cameroncooke/axe/axe';
    try {
      await navigator.clipboard.writeText(cmd);
      showToast('AXe install command copied');
    } catch {
      showToast(cmd);
    }
  });

  $('axe-banner-recheck').addEventListener('click', async () => {
    await refreshState(true);
    if (snapshot?.env.axeInstalled) {
      showToast('AXe detected — interactive mode enabled!');
    } else {
      showToast('AXe not detected on PATH yet');
    }
  });

  $('update-banner-dismiss').addEventListener('click', () => {
    updateBannerDismissed = true;
    $('update-banner').classList.remove('visible');
  });

  $('axe-banner-dismiss').addEventListener('click', () => {
    axeBannerDismissed = true;
    $('axe-banner').classList.remove('visible');
  });

  $('cap-badge').addEventListener('click', () => {
    if (snapshot && !snapshot.demoMode && snapshot.env.state === 'ready' && !snapshot.capabilities.accessibilityTree) {
      axeBannerDismissed = false;
      $('axe-banner').classList.add('visible');
    }
  });

  $('pill-home').addEventListener('click', () => void sendManualInput({ type: 'button', button: 'home' }));

  $('pill-rotate-left').addEventListener('click', () => rotateDevice('left'));

  $('pill-rotate-right').addEventListener('click', () => rotateDevice('right'));

  for (const [id, position] of FOLD_BUTTONS) $(id).addEventListener('click', () => foldDevice(position));

  $('pill-shot').addEventListener('click', () => void attachScreenshotOrAnnotation('screenshots', false));

  $('pill-inspect').addEventListener('click', () => setUiMode(uiMode === 'inspect' ? 'live' : 'inspect'));

  $('pill-annotate').addEventListener('click', () => setUiMode(uiMode === 'annotate' ? 'live' : 'annotate'));

  $('pill-logs').addEventListener('click', () => {
    const open = $('log-drawer').classList.toggle('open');
    $('pill-logs').classList.toggle('active', open);
    if (open) void loadInitialLogs();
  });
}
