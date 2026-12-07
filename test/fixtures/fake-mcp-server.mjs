// A stand-in MCP server for the launcher tests: answers initialize and a few test tools over stdio.
import fs from 'node:fs';

const build = (() => {
  try {
    return JSON.parse(fs.readFileSync(process.env.IOS_SIMULATOR_BUILD_INFO, 'utf8')).buildId;
  } catch {
    return null;
  }
})();
let initializeCount = 0;
let clientName = null;
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

function handle(message) {
  if (message.method === 'initialize') {
    initializeCount++;
    clientName = message.params?.clientInfo?.name ?? null;
    send({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: message.params.protocolVersion, capabilities: { tools: { listChanged: true } }, serverInfo: { name: 'fake', version: build } } });
  } else if (message.method === 'tools/call') {
    const { name, arguments: args = {} } = message.params;
    if (name === 'whoami') send({ jsonrpc: '2.0', id: message.id, result: { pid: process.pid, build, initializeCount, clientName } });
    else if (name === 'wait') setTimeout(() => send({ jsonrpc: '2.0', id: message.id, result: { pid: process.pid, waited: true } }), args.ms);
    else if (name === 'crash') process.exit(3);
  }
}

let pending = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  pending += chunk;
  let newline;
  while ((newline = pending.indexOf('\n')) >= 0) {
    const line = pending.slice(0, newline);
    pending = pending.slice(newline + 1);
    if (line.trim()) handle(JSON.parse(line));
  }
});
process.stdin.on('end', () => process.exit(0));
