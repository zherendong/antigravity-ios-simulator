// The setup screen, shown until Xcode and a simulator are ready.

import type { PublicAppSnapshot } from '../shared/types.js';
import { $, escapeHtml, showToast } from './dom.js';
import { app } from './host.js';
import { refreshState, toggleDemoMode } from './session.js';

// --- Setup Wizard (6-state auto-polling) ---
export function renderSetupWizard(snap: PublicAppSnapshot) {
  const env = snap.env;
  const container = $('setup-screen');
  const xcodeDone = env.xcodeInstalled;
  const selectDone =
    env.state === 'xcode_license_pending' || env.state === 'runtime_missing' || env.state === 'ready';
  const licenseDone = env.state === 'runtime_missing' || env.state === 'ready';
  const runtimeDone = env.state === 'ready';

  let primaryBtnHtml = `<button id="setup-primary" class="primary-btn">Open Mac App Store</button>`;
  if (
    env.state === 'xcode_not_selected' ||
    env.state === 'xcode_license_pending' ||
    env.state === 'runtime_missing'
  ) {
    primaryBtnHtml = `<button id="setup-primary" class="primary-btn">Re-check Environment</button>`;
  } else if (env.state === 'non_macos') {
    primaryBtnHtml = `<button id="setup-primary" class="primary-btn">Launch Demo Mode</button>`;
  }

  container.innerHTML = `
    <div>
      <div class="setup-head">
        <h1>Set up the iOS simulator</h1>
        <p>${escapeHtml(env.message)}</p>
      </div>
      <div class="step-list">
        <div class="step-item">
          <span class="step-dot ${xcodeDone ? 'done' : ''}">${xcodeDone ? '✓' : ''}</span>
          <div>
            <div class="step-title">Install Xcode</div>
            <div class="step-desc">${xcodeDone ? `Found at ${escapeHtml(env.xcodePath || 'Xcode.app')}` : 'Free from the Mac App Store.'}</div>
          </div>
        </div>
        <div class="step-item ${!xcodeDone ? 'muted' : ''}">
          <span class="step-dot ${selectDone ? 'done' : ''}">${selectDone ? '✓' : ''}</span>
          <div>
            <div class="step-title">Select Xcode Developer Tools</div>
            <div class="step-desc">${selectDone ? 'Active developer directory configured.' : 'Available once Xcode is installed.'}</div>
            ${env.commands.selectXcode ? `<div class="cmd-chip" id="cmd-select-xcode">📋 ${escapeHtml(env.commands.selectXcode)}</div>` : ''}
          </div>
        </div>
        <div class="step-item ${!selectDone ? 'muted' : ''}">
          <span class="step-dot ${licenseDone ? 'done' : ''}">${licenseDone ? '✓' : ''}</span>
          <div>
            <div class="step-title">Accept Xcode License</div>
            <div class="step-desc">${licenseDone ? 'Xcode license accepted.' : 'Requires admin (sudo) once after installing Xcode.'}</div>
            ${env.commands.acceptLicense ? `<div class="cmd-chip" id="cmd-accept-license">📋 ${escapeHtml(env.commands.acceptLicense)}</div>` : ''}
          </div>
        </div>
        <div class="step-item ${!licenseDone ? 'muted' : ''}">
          <span class="step-dot ${runtimeDone ? 'done' : ''}">${runtimeDone ? '✓' : ''}</span>
          <div>
            <div class="step-title">Install iOS Simulator Runtime</div>
            <div class="step-desc">${runtimeDone ? `${env.iosRuntimesCount} runtime(s) ready.` : 'Download an iOS runtime via Xcode or CLI.'}</div>
            ${env.commands.downloadRuntime ? `<div class="cmd-chip" id="cmd-download-runtime">📋 ${escapeHtml(env.commands.downloadRuntime)}</div>` : ''}
          </div>
        </div>
        <div class="step-item">
          <span class="step-dot ${env.axeInstalled ? 'done' : ''}">${env.axeInstalled ? '✓' : ''}</span>
          <div>
            <div class="step-title">Optional: AXe Interactive Driver</div>
            <div class="step-desc">${env.axeInstalled ? 'AXe detected (direct touch & UI tree enabled).' : 'Unlocks 30fps live touch & DevTools element picker.'}</div>
            ${env.commands.installAxe ? `<div class="cmd-chip" id="cmd-install-axe">📋 ${escapeHtml(env.commands.installAxe)}</div>` : ''}
          </div>
        </div>
      </div>
      <div class="setup-poll">Checking automatically every 3 seconds…</div>
    </div>
    <div class="setup-foot">
      ${primaryBtnHtml}
      ${env.state !== 'non_macos' ? `<button id="setup-demo" class="secondary-btn">Preview in Demo Mode (No Xcode)</button>` : ''}
    </div>
  `;

  const bindCopyChip = (id: string, cmd?: string) => {
    const el = document.getElementById(id);
    if (!el || !cmd) return;
    el.dataset.copy = cmd;
    el.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(cmd);
        showToast('Command copied to clipboard');
      } catch {
        showToast(cmd);
      }
    });
  };
  bindCopyChip('cmd-select-xcode', env.commands.selectXcode);
  bindCopyChip('cmd-accept-license', env.commands.acceptLicense);
  bindCopyChip('cmd-download-runtime', env.commands.downloadRuntime);
  bindCopyChip('cmd-install-axe', env.commands.installAxe);

  const primary = document.getElementById('setup-primary');
  primary?.addEventListener('click', async () => {
    if (env.state === 'xcode_missing') {
      await app.openLink({ url: 'https://apps.apple.com/app/xcode/id497799835' });
    } else if (env.state === 'non_macos') {
      await toggleDemoMode(true);
    } else {
      await refreshState(true);
      showToast('Environment re-checked');
    }
  });

  document.getElementById('setup-demo')?.addEventListener('click', () => void toggleDemoMode(true));
}
