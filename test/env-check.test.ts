import { describe, expect, it } from 'vitest';
import {
  classifyEnvironment,
  findXcodeApp,
  isLicenseOrFirstLaunchPending,
  parseSimctlRuntimes,
  probeEnvironment,
  probeEnvironmentAsync,
} from '../src/driver/env-check.js';

describe('env-check', () => {
  it('detects non-macOS platforms', () => {
    const res = classifyEnvironment({
      platform: 'linux',
      xcodeAppPath: null,
      developerDir: null,
      iosRuntimes: [],
      axePath: null,
    });
    expect(res.state).toBe('non_macos');
  });

  it('detects xcode_missing when neither Xcode.app nor developer dir is present', () => {
    const res = classifyEnvironment({
      platform: 'darwin',
      xcodeAppPath: null,
      developerDir: '/Library/Developer/CommandLineTools',
      iosRuntimes: [],
      axePath: null,
    });
    expect(res.state).toBe('xcode_missing');
    expect(res.xcodeInstalled).toBe(false);
  });

  it('detects xcode_not_selected when Xcode.app exists but CommandLineTools is active', () => {
    const res = classifyEnvironment({
      platform: 'darwin',
      xcodeAppPath: '/Applications/Xcode.app',
      developerDir: '/Library/Developer/CommandLineTools',
      iosRuntimes: [],
      axePath: null,
    });
    expect(res.state).toBe('xcode_not_selected');
    expect(res.commands.selectXcode).toContain('sudo xcode-select -s');
  });

  it('detects xcode_license_pending when Xcode is selected but license is not accepted yet', () => {
    const res = classifyEnvironment({
      platform: 'darwin',
      xcodeAppPath: '/Applications/Xcode.app',
      developerDir: '/Applications/Xcode.app/Contents/Developer',
      licensePending: true,
      iosRuntimes: [],
      axePath: null,
    });
    expect(res.state).toBe('xcode_license_pending');
    expect(res.commands.acceptLicense).toBe('sudo xcodebuild -license accept && xcodebuild -runFirstLaunch');
  });

  it('detects runtime_missing when Xcode is selected but no iOS runtime exists', () => {
    const res = classifyEnvironment({
      platform: 'darwin',
      xcodeAppPath: '/Applications/Xcode.app',
      developerDir: '/Applications/Xcode.app/Contents/Developer',
      iosRuntimes: [],
      axePath: null,
    });
    expect(res.state).toBe('runtime_missing');
    expect(res.commands.downloadRuntime).toBe('xcodebuild -downloadPlatform iOS');
  });

  it('returns ready and reflects optional AXe installation', () => {
    const readyNoAxe = classifyEnvironment({
      platform: 'darwin',
      xcodeAppPath: '/Applications/Xcode.app',
      developerDir: '/Applications/Xcode.app/Contents/Developer',
      iosRuntimes: ['iOS 18.4'],
      axePath: null,
    });
    expect(readyNoAxe.state).toBe('ready');
    expect(readyNoAxe.axeInstalled).toBe(false);
    expect(readyNoAxe.commands.installAxe).toBe('brew install cameroncooke/axe/axe');

    const readyWithAxe = classifyEnvironment({
      platform: 'darwin',
      xcodeAppPath: '/Applications/Xcode.app',
      developerDir: '/Applications/Xcode.app/Contents/Developer',
      iosRuntimes: ['iOS 18.4'],
      axePath: '/opt/homebrew/bin/axe',
    });
    expect(readyWithAxe.state).toBe('ready');
    expect(readyWithAxe.axeInstalled).toBe(true);
    expect(readyWithAxe.commands.installAxe).toBeUndefined();
  });

  it('parses available iOS runtimes from simctl JSON', () => {
    const json = JSON.stringify({
      runtimes: [
        { name: 'iOS 18.4', platform: 'iOS', isAvailable: true },
        { name: 'iOS 17.0', platform: 'iOS', isAvailable: false },
        { name: 'watchOS 11.0', platform: 'watchOS', isAvailable: true },
      ],
    });
    expect(parseSimctlRuntimes(json)).toEqual(['iOS 18.4']);
  });

  it('prefers active xcode-select app bundle when multiple Xcodes are installed', () => {
    const existing = new Set(['/Applications/Xcode.app', '/Applications/Xcode-beta.app']);
    const exists = (p: string) => existing.has(p);
    const readdir = () => ['Xcode.app', 'Xcode-beta.app'];

    expect(findXcodeApp('/Applications/Xcode-beta.app/Contents/Developer', exists, readdir)).toBe(
      '/Applications/Xcode-beta.app',
    );
    expect(findXcodeApp('/Library/Developer/CommandLineTools', exists, readdir)).toBe('/Applications/Xcode.app');
  });

  it('only reports a pending license for license text or a real non-zero exit, not a timeout', () => {
    const ok = { ok: true, stdout: '', stderr: '', exitStatus: 0 };
    const timedOut = { ok: false, stdout: '', stderr: 'spawnSync xcodebuild ETIMEDOUT', exitStatus: null };
    const firstLaunchNeeded = { ok: false, stdout: '', stderr: '', exitStatus: 69 };
    const licenseText = { ok: false, stdout: '', stderr: 'You have not agreed to the Xcode license agreements.', exitStatus: 69 };

    expect(isLicenseOrFirstLaunchPending(ok)).toBe(false);
    expect(isLicenseOrFirstLaunchPending(timedOut)).toBe(false);
    expect(isLicenseOrFirstLaunchPending(firstLaunchNeeded)).toBe(true);
    expect(isLicenseOrFirstLaunchPending(licenseText)).toBe(true);
    expect(isLicenseOrFirstLaunchPending(ok, 'Agreeing to the Xcode/iOS license requires admin privileges')).toBe(true);
  });

  it.runIf(process.platform === 'darwin')('checks again without blocking the server, finding the same', async () => {
    let ticks = 0;
    const timer = setInterval(() => ticks++, 5);
    const again = await probeEnvironmentAsync();
    clearInterval(timer);
    expect(ticks).toBeGreaterThan(0);  // timers ran while the commands did
    expect(again).toEqual(probeEnvironment());
  }, 20_000);
});
