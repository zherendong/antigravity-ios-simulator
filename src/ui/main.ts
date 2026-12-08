// The pane's entry: renders the server's state as it arrives, and starts the pane.

import type { PrivateAppSnapshot } from '../shared/types.js';
import { applyDocumentTheme, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps';
import { $ } from './dom.js';
import { PANE_BUILD_ID, app } from './host.js';
import { applySnapshotFrom, ensureEnvPolling, refreshState, setSnapshot, snapshot, stopEnvPolling, takeSnapshotTicket } from './session.js';
import { clearFrames, forgetShownFrame, installFrameRateBadge, setDisplayedFrameUdid } from './frames.js';
import { initVideoSupport } from './video.js';
import { bumpTransportGen, fallbackTimer, installTransportPause, setWsUrl, startTransport, stopTransport, ws, wsUrlPrivate } from './transport.js';
import { applyZoom, forgetInnerFrame, forgetOrientationReports, installLayout, setShowBezel, setZoomFactor, showBezel, updateDeviceRotation, updateScreenBoxSize } from './layout.js';
import { forgetPendingScreen, installFoldSlider, syncFold } from './fold.js';
import { installTouchInput, resetLivePointer } from './touch.js';
import { installInspectControls, setUiMode, uiMode, updateBezelTouchable } from './inspect.js';
import { installLogDrawer, loadInitialLogs, logsUdid, resetLogs, setShowSystemLogs, showSystemLogs } from './logs.js';
import { renderSetupWizard } from './setup.js';
import { axeBannerDismissed, installMenus, renderDeviceMenu, updateBannerDismissed } from './menus.js';

let prefsHydrated = false;

let prevActiveState: string | null = null;

export function applySnapshot(next: PrivateAppSnapshot) {
  const prevUdid = snapshot?.activeUdid ?? null;
  const deviceChanged = prevUdid !== next.activeUdid;
  const gotNewWsUrl = Boolean(next.wsUrl && next.wsUrl !== wsUrlPrivate);

  setSnapshot(next);
  if (next.wsUrl) setWsUrl(next.wsUrl);

  if (deviceChanged) {
    bumpTransportGen();
    forgetShownFrame();
    forgetOrientationReports();
    clearFrames();
    resetLivePointer();
    // Inspect and Annotate work on one device's frozen screen; leave them when the device changes.
    if (uiMode !== 'live') setUiMode('live');
    resetLogs();
  }

  if (!prefsHydrated) {
    prefsHydrated = true;
    if (next.prefs.zoom !== undefined) setZoomFactor(next.prefs.zoom);
    if (next.prefs.showBezel !== undefined) setShowBezel(next.prefs.showBezel);
    setShowSystemLogs(next.prefs.showSystemLogs ?? showSystemLogs);
  }

  const badge = $('cap-badge');
  badge.className = `badge ${next.capabilities.kind}`;
  badge.textContent = next.capabilities.label;
  badge.title = !next.capabilities.accessibilityTree
    ? 'Click for the AXe install command (needed for the element inspector)'
    : next.capabilities.kind === 'native'
      ? 'Input and the element inspector run through the plugin\'s own helpers'
      : next.capabilities.label;
  $('btn-exit-demo').style.display = next.demoMode ? 'inline-flex' : 'none';
  $('menu-demo-btn').textContent = next.demoMode ? 'Exit Demo Mode' : 'Switch to Demo Mode';

  const paneIsStale = PANE_BUILD_ID !== 'dev' && Boolean(next.buildId) && next.buildId !== 'dev' && next.buildId !== PANE_BUILD_ID;
  $('update-banner').classList.toggle('visible', paneIsStale && !updateBannerDismissed);
  const showAxeBanner = !next.demoMode && next.env.state === 'ready' && !next.capabilities.accessibilityTree && !axeBannerDismissed;
  $('axe-banner').classList.toggle('visible', showAxeBanner);
  if (next.env.commands.installAxe) {
    $('axe-banner-copy').textContent = `📋 ${next.env.commands.installAxe}`;
    $('axe-banner-copy').dataset.copy = next.env.commands.installAxe;
  }

  renderDeviceMenu(next);

  const dev = next.activeDevice;
  // Same device, new state (e.g. shut down from another tool): drop the stale picture and reconnect so the
  // stream stops or starts with the device.
  const activeStateChanged = !deviceChanged && prevActiveState !== null && dev?.state !== prevActiveState;
  prevActiveState = dev?.state ?? null;
  if (activeStateChanged) {
    if (dev?.state !== 'Booted') {
      clearFrames();
      setDisplayedFrameUdid(null);
    }
    startTransport();
  }
  // Boot is offered only for a simulator that is shut down; one that is booting says so instead.
  const bootBtn = $<HTMLButtonElement>('btn-boot');
  const booting = dev?.state === 'Booting';
  bootBtn.style.display = dev && dev.state !== 'Booted' ? 'inline-flex' : 'none';
  bootBtn.disabled = booting;
  bootBtn.textContent = booting ? 'Booting…' : 'Boot';

  const bezel = $('bezel');
  bezel.classList.toggle('frameless', !showBezel);
  updateBezelTouchable();

  const needsSetup = !next.demoMode && next.env.state !== 'ready';
  const setupEl = $('setup-screen');
  if (needsSetup) {
    if (uiMode !== 'live') setUiMode('live');
    setupEl.style.display = 'flex';
    renderSetupWizard(next);
    stopTransport();
    ensureEnvPolling();
  } else {
    setupEl.style.display = 'none';
    stopEnvPolling();
    // Also upgrade from polling to WebSocket once the private wsUrl arrives
    if (deviceChanged || (!ws && !fallbackTimer) || (gotNewWsUrl && !ws)) {
      startTransport();
    }
    if (deviceChanged || logsUdid !== next.activeUdid) {
      void loadInitialLogs();
    }
    if (uiMode !== 'live' && !next.demoMode && dev?.state !== 'Booted') {
      setUiMode('live');
    }
  }
  if (deviceChanged) {
    forgetInnerFrame();
    forgetPendingScreen();
  }
  syncFold();
  updateScreenBoxSize();
  applyZoom();
  updateDeviceRotation();  // the server's portrait/landscape counts when the helper has not reported
}

// The modules import each other, so none wires itself to the page while loading (a module it uses may not have run
// yet); the entry, which runs after all of them, wires them here.
installFrameRateBadge();
installTransportPause();
installFoldSlider();
installLayout();
installTouchInput();
installInspectControls();
installLogDrawer();
installMenus();

// The host's callbacks are registered before connecting, so the first tool result is not missed.
app.ontoolresult = (result: any) => {
  const sc = result?.structuredContent;
  if (sc && sc.env && sc.capabilities) {
    applySnapshotFrom(takeSnapshotTicket(), { ...sc, wsUrl: wsUrlPrivate, httpUrl: null, port: 0 } as PrivateAppSnapshot);
    if (!wsUrlPrivate) {
      void refreshState(false);
    }
  }
};

app.onhostcontextchanged = (ctx: any) => {
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function init() {
  await initVideoSupport();
  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  await refreshState(false);
}

void init();
