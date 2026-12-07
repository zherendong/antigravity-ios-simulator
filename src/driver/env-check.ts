import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import type { EnvStatus } from '../shared/types.js';

export interface EnvProbeInputs {
  platform: string;
  xcodeAppPath: string | null;
  developerDir: string | null;
  licensePending?: boolean;
  iosRuntimes: string[];
  axePath: string | null;
}

export function parseSimctlRuntimes(jsonText: string): string[] {
  try {
    const parsed = JSON.parse(jsonText) as {
      runtimes?: Array<{ name?: string; identifier?: string; isAvailable?: boolean; platform?: string }>;
    };
    const runtimes = parsed.runtimes ?? [];
    return runtimes
      .filter((r) => {
        if (r.isAvailable === false) return false;
        const name = (r.name ?? '').toLowerCase();
        const id = (r.identifier ?? '').toLowerCase();
        const plat = (r.platform ?? '').toLowerCase();
        return plat === 'ios' || name.startsWith('ios') || id.includes('ios');
      })
      .map((r) => r.name || r.identifier || 'iOS Runtime');
  } catch {
    return [];
  }
}

export function classifyEnvironment(inputs: EnvProbeInputs): EnvStatus {
  const axeInstalled = Boolean(inputs.axePath);
  const installAxeCmd = 'brew install cameroncooke/axe/axe';

  if (inputs.platform !== 'darwin') {
    return {
      state: 'non_macos',
      platform: inputs.platform,
      xcodeInstalled: false,
      xcodePath: null,
      developerDir: null,
      iosRuntimesCount: 0,
      iosRuntimes: [],
      axeInstalled: false,
      axePath: null,
      message: 'Apple iOS Simulator requires macOS. You can still preview the UI in Demo Mode.',
      commands: {},
    };
  }

  const devDirIsXcode = Boolean(
    inputs.developerDir && inputs.developerDir.includes('.app/Contents/Developer'),
  );

  if (!inputs.xcodeAppPath && !devDirIsXcode) {
    return {
      state: 'xcode_missing',
      platform: inputs.platform,
      xcodeInstalled: false,
      xcodePath: null,
      developerDir: inputs.developerDir,
      iosRuntimesCount: 0,
      iosRuntimes: [],
      axeInstalled,
      axePath: inputs.axePath,
      message: 'Xcode is required to run iOS Simulators on macOS.',
      commands: {
        installAxe: axeInstalled ? undefined : installAxeCmd,
      },
    };
  }

  if (inputs.xcodeAppPath && !devDirIsXcode) {
    const targetDevDir = `${inputs.xcodeAppPath}/Contents/Developer`;
    return {
      state: 'xcode_not_selected',
      platform: inputs.platform,
      xcodeInstalled: true,
      xcodePath: inputs.xcodeAppPath,
      developerDir: inputs.developerDir,
      iosRuntimesCount: 0,
      iosRuntimes: [],
      axeInstalled,
      axePath: inputs.axePath,
      message: `Xcode was found at ${inputs.xcodeAppPath}, but xcode-select still points to Command Line Tools.`,
      commands: {
        selectXcode: `sudo xcode-select -s "${targetDevDir}"`,
        installAxe: axeInstalled ? undefined : installAxeCmd,
      },
    };
  }

  if (inputs.licensePending) {
    return {
      state: 'xcode_license_pending',
      platform: inputs.platform,
      xcodeInstalled: true,
      xcodePath: inputs.xcodeAppPath,
      developerDir: inputs.developerDir,
      iosRuntimesCount: 0,
      iosRuntimes: [],
      axeInstalled,
      axePath: inputs.axePath,
      message: 'Xcode license and first-launch setup must be accepted with admin privileges before downloading runtimes.',
      commands: {
        acceptLicense: 'sudo xcodebuild -license accept && xcodebuild -runFirstLaunch',
        downloadRuntime: 'xcodebuild -downloadPlatform iOS',
        installAxe: axeInstalled ? undefined : installAxeCmd,
      },
    };
  }

  if (inputs.iosRuntimes.length === 0) {
    return {
      state: 'runtime_missing',
      platform: inputs.platform,
      xcodeInstalled: true,
      xcodePath: inputs.xcodeAppPath,
      developerDir: inputs.developerDir,
      iosRuntimesCount: 0,
      iosRuntimes: [],
      axeInstalled,
      axePath: inputs.axePath,
      message: 'Xcode is ready, but no available iOS Simulator runtime is installed yet.',
      commands: {
        downloadRuntime: 'xcodebuild -downloadPlatform iOS',
        installAxe: axeInstalled ? undefined : installAxeCmd,
      },
    };
  }

  return {
    state: 'ready',
    platform: inputs.platform,
    xcodeInstalled: true,
    xcodePath: inputs.xcodeAppPath,
    developerDir: inputs.developerDir,
    iosRuntimesCount: inputs.iosRuntimes.length,
    iosRuntimes: inputs.iosRuntimes,
    axeInstalled,
    axePath: inputs.axePath,
    message: axeInstalled
      ? `Ready with ${inputs.iosRuntimes[0]} and AXe interactive driver.`
      : `Ready with ${inputs.iosRuntimes[0]} (simctl baseline). Install AXe to unlock direct touch & UI tree inspection.`,
    commands: {
      installAxe: axeInstalled ? undefined : installAxeCmd,
    },
  };
}

export interface CommandResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  /** Exit code when the process ran and exited; null after a timeout, signal or spawn failure. */
  exitStatus: number | null;
}

function tryExecWithStderr(bin: string, args: string[], timeout = 3500): CommandResult {
  try {
    const stdout = execFileSync(bin, args, {
      encoding: 'utf8',
      timeout,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    return { ok: true, stdout, stderr: '', exitStatus: 0 };
  } catch (err: any) {
    return {
      ok: false,
      stdout: String(err?.stdout ?? '').trim(),
      stderr: String(err?.stderr ?? err?.message ?? '').trim(),
      exitStatus: typeof err?.status === 'number' ? err.status : null,
    };
  }
}

/**
 * Decides whether to send the user to `sudo xcodebuild -license accept && xcodebuild -runFirstLaunch`.
 * Only license text or a real non-zero exit of `-checkFirstLaunchStatus` counts; a timeout or a
 * spawn failure says nothing about the license.
 */
export function isLicenseOrFirstLaunchPending(firstLaunch: CommandResult, runtimesStderr = ''): boolean {
  const text = `${firstLaunch.stdout}\n${firstLaunch.stderr}\n${runtimesStderr}`;
  if (/license|agreed to the xcode/i.test(text)) return true;
  return !firstLaunch.ok && firstLaunch.exitStatus !== null && firstLaunch.exitStatus !== 0;
}

function tryExec(bin: string, args: string[], timeout = 3500): string | null {
  const res = tryExecWithStderr(bin, args, timeout);
  return res.ok ? res.stdout : null;
}

export function findXcodeApp(
  selectedDeveloperDir?: string | null,
  exists: (p: string) => boolean = fs.existsSync,
  readdir: (p: string) => string[] = fs.readdirSync,
): string | null {
  if (selectedDeveloperDir) {
    const m = selectedDeveloperDir.match(/^(\/.*?\.app)\/Contents\/Developer\/?$/);
    if (m && exists(m[1])) return m[1];
  }
  const candidates = ['/Applications/Xcode.app', '/Applications/Xcode-beta.app'];
  for (const p of candidates) {
    if (exists(p)) return p;
  }
  try {
    const entries = readdir('/Applications');
    const found = entries.find((e) => /^Xcode.*\.app$/i.test(e));
    if (found) return `/Applications/${found}`;
  } catch {}
  return null;
}

function findAxeBinary(): string | null {
  if (process.env.IOS_SIMULATOR_DISABLE_AXE === '1') return null;  // run as if AXe were not installed
  const fromPath = tryExec('which', ['axe'], 1500);
  if (fromPath) return fromPath;
  for (const p of ['/opt/homebrew/bin/axe', '/usr/local/bin/axe']) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

export function probeEnvironment(): EnvStatus {
  if (process.platform !== 'darwin') {
    return classifyEnvironment({
      platform: process.platform,
      xcodeAppPath: null,
      developerDir: null,
      licensePending: false,
      iosRuntimes: [],
      axePath: null,
    });
  }

  const developerDir = tryExec('xcode-select', ['-p']);
  const xcodeAppPath = findXcodeApp(developerDir);
  const axePath = findAxeBinary();

  let licensePending = false;
  let iosRuntimes: string[] = [];
  if (developerDir && developerDir.includes('.app/Contents/Developer')) {
    const firstLaunch = tryExecWithStderr('xcodebuild', ['-checkFirstLaunchStatus'], 4000);
    const runtimesRes = tryExecWithStderr('xcrun', ['simctl', 'list', 'runtimes', '-j'], 5000);
    if (isLicenseOrFirstLaunchPending(firstLaunch, runtimesRes.stderr)) {
      licensePending = true;
    } else if (runtimesRes.ok && runtimesRes.stdout) {
      iosRuntimes = parseSimctlRuntimes(runtimesRes.stdout);
    }
  }

  return classifyEnvironment({
    platform: process.platform,
    xcodeAppPath,
    developerDir,
    licensePending,
    iosRuntimes,
    axePath,
  });
}
