#!/usr/bin/env node
// Stands in for native/sim-ax in tests. FAKE_SIM_AX_MODE picks the behavior:
//   (unset)     ready, then a one-button tree per request, labeled with the request id
//   fail-start  reports that it could not start and exits 1
//   error       ready, then an error reply per request
//   silent      ready, then never answers
import readline from 'node:readline';

const mode = process.env.FAKE_SIM_AX_MODE ?? '';
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

if (mode === 'fail-start') {
  send({ ready: false, error: 'Simulator not found' });
  process.exit(1);
}
send({ ready: true });

const udid = process.argv[process.argv.indexOf('--udid') + 1];
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const [command, id] = line.trim().split(' ');
  if (command === 'shot' && mode !== 'silent') {
    send({ id: Number(id), ok: true, image: Buffer.from(`jpeg turned ${line.trim().split(' ')[2]}`).toString('base64'), mimeType: 'image/jpeg', width: 3, height: 2 });
    return;
  }
  if (command !== 'tree' || mode === 'silent') return;
  if (mode === 'error') {
    send({ id: Number(id), ok: false, error: 'No app is in front', retry: true });
    return;
  }
  send({
    id: Number(id),
    ok: true,
    truncated: false,
    process: 'FakeApp',
    tree: {
      type: 'Application',
      label: udid,
      enabled: true,
      frame: { x: 0, y: 0, width: 440, height: 956 },
      children: [
        { type: 'Button', label: `read ${id}`, identifier: 'b', enabled: false, frame: { x: 10, y: 20, width: 30, height: 40 }, children: [] },
      ],
    },
  });
});
