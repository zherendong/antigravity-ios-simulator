// Launcher for the plugin's MCP server; Antigravity starts this file (see mcp_config.json).
//
// It runs dist/server/index.js as a child process and passes MCP messages (newline-delimited JSON-RPC over
// stdio) between the host and that child. Because the host only ever talks to this process:
//   - When dist/build-info.json shows a new build id (Antigravity replaced the plugin folder with an update,
//     or a developer pulled or rebuilt), it waits for requests in progress, stops the old server (which waits
//     for its own child processes), starts the new one, replays the host's initialize handshake to it, and
//     tells the host that tools and resources may have changed. Messages that arrive meanwhile are queued.
//   - When the server exits unexpectedly, it is started again the same way, with a growing delay if it keeps
//     failing. Either way the plugin stays connected instead of disappearing from the host.
//
// No dependencies: this file must run before anything is built. Settings for tests:
//   IOS_SIMULATOR_SERVER (server entry), IOS_SIMULATOR_BUILD_INFO (file to watch), IOS_SIMULATOR_POLL_MS.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const serverPath = process.env.IOS_SIMULATOR_SERVER || path.join(root, 'dist', 'server', 'index.js');
const buildInfoPath = process.env.IOS_SIMULATOR_BUILD_INFO || path.join(root, 'dist', 'build-info.json');
const pollMs = Number(process.env.IOS_SIMULATOR_POLL_MS) || 2000;
const serverArgs = process.argv.slice(2);

const DRAIN_MS = 5000;  // how long requests in progress may finish before a swap answers them with an error
const STOP_MS = 5000;  // how long the old server may take to exit before it is killed
const INIT_MS = 20000;

function log(message) {
  process.stderr.write(`[ios-simulator launcher] ${message}\n`);
}

function readBuildId() {
  try {
    const info = JSON.parse(fs.readFileSync(buildInfoPath, 'utf8'));
    return typeof info.buildId === 'string' ? info.buildId : null;
  } catch {
    return null;  // missing, or being replaced right now
  }
}

function writeHost(message) {
  process.stdout.write(`${typeof message === 'string' ? message : JSON.stringify(message)}\n`);
}

/** Calls onLine for each complete line arriving on a stream. */
function readLines(stream, onLine) {
  let pending = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    pending += chunk;
    let newline;
    while ((newline = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, newline).replace(/\r$/, '');
      pending = pending.slice(newline + 1);
      if (line.trim()) onLine(line);
    }
  });
}

function parse(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let child = null;
let busy = false;  // a swap or restart is in progress: host messages wait in `queue`
const queue = [];
let initializeRequest = null;  // the host's initialize request, replayed to every later server
let initializeAnswered = false;  // the host has its initialize result, so later servers get a replay
let initializedNotification = null;
const pendingFromHost = new Map();  // host request id -> request, until the server answers
let replayWaiter = null;  // { id, resolve } while a replayed initialize is in flight
let replayCount = 0;
let currentBuildId = readBuildId();
let crashes = [];
let shuttingDown = false;

function requestKey(id) {
  return JSON.stringify(id);
}

function startChild() {
  const proc = spawn(process.execPath, [serverPath, ...serverArgs], { stdio: ['pipe', 'pipe', 'inherit'] });
  proc.stdin.on('error', () => {});
  readLines(proc.stdout, (line) => {
    if (proc !== child) return;
    const message = parse(line);
    if (message && replayWaiter && message.id === replayWaiter.id && !message.method) {
      replayWaiter.resolve(message);  // the host already has an initialize result; this one stays here
      return;
    }
    if (message && message.id !== undefined && !message.method) {
      pendingFromHost.delete(requestKey(message.id));
      if (initializeRequest && message.id === initializeRequest.id) initializeAnswered = true;
    }
    writeHost(line);
  });
  proc.on('exit', (code, signal) => {
    if (proc !== child || shuttingDown) return;
    child = null;
    log(`server exited (code ${code ?? 'none'}, signal ${signal ?? 'none'}); starting it again`);
    void replaceServer('restart');
  });
  return proc;
}

function stopChild(proc) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const kill = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch {}
    }, STOP_MS);
    proc.on('exit', () => {
      clearTimeout(kill);
      resolve();
    });
    try { proc.stdin.end(); } catch {}
    try { proc.kill('SIGTERM'); } catch {}
  });
}

/** Sends the host's initialize handshake to a fresh server and waits for its answer. */
async function replayHandshake(proc) {
  if (!initializeAnswered) return true;  // the host's own initialize (queued or still to come) reaches this server
  const id = `launcher-initialize-${++replayCount}`;
  const answered = new Promise((resolve) => {
    replayWaiter = { id, resolve };
  });
  proc.stdin.write(`${JSON.stringify({ ...initializeRequest, id })}\n`);
  const result = await Promise.race([answered, sleep(INIT_MS).then(() => null)]);
  replayWaiter = null;
  if (!result || result.error) return false;
  if (initializedNotification) proc.stdin.write(`${JSON.stringify(initializedNotification)}\n`);
  return true;
}

/** Swaps in a server for a new build, or restarts one that exited. */
async function replaceServer(reason) {
  if (busy) return;
  busy = true;
  try {
    if (reason === 'update') {
      const deadline = Date.now() + DRAIN_MS;
      while (pendingFromHost.size > 0 && Date.now() < deadline) await sleep(25);
    } else {
      const now = Date.now();
      crashes = [...crashes.filter((t) => now - t < 60_000), now];
      await sleep(Math.min(30_000, 500 * 2 ** (crashes.length - 1)));
    }
    for (const request of pendingFromHost.values()) {
      writeHost({
        jsonrpc: '2.0',
        id: request.id,
        error: { code: -32603, message: 'The iOS Simulator plugin restarted its server; please try again.' },
      });
    }
    pendingFromHost.clear();

    const old = child;
    child = null;
    await stopChild(old);
    for (;;) {
      if (shuttingDown) return;
      const proc = startChild();
      child = proc;
      if (await replayHandshake(proc)) break;
      log('the new server did not complete the initialize handshake; trying again');
      child = null;
      await stopChild(proc);
      await sleep(2000);
    }
    if (reason === 'update') log(`now running build ${currentBuildId}`);
    if (initializedNotification) {
      writeHost({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
      writeHost({ jsonrpc: '2.0', method: 'notifications/resources/list_changed' });
    }
  } finally {
    busy = false;
  }
  while (queue.length > 0 && child && !busy) forward(queue.shift());
}

/** Hands a host message to the current server, remembering requests until they are answered. */
function forward(line) {
  const message = parse(line);
  if (message?.method && message.id !== undefined) pendingFromHost.set(requestKey(message.id), message);
  child.stdin.write(`${line}\n`);
}

readLines(process.stdin, (line) => {
  const message = parse(line);
  if (message?.method === 'initialize' && message.id !== undefined) initializeRequest = message;
  else if (message?.method === 'notifications/initialized') initializedNotification = message;
  if (busy || !child) queue.push(line);
  else forward(line);
});

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  await stopChild(child);
  process.exit(0);
}
process.stdin.on('end', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());

setInterval(() => {
  const buildId = readBuildId();
  if (!buildId || buildId === currentBuildId || busy) return;
  log(`build ${buildId} found (was ${currentBuildId ?? 'none'}); swapping servers`);
  currentBuildId = buildId;
  void replaceServer('update');
}, pollMs).unref();

child = startChild();
