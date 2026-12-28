// The only way out of an agent's container, which has no network. In the container, this program listens where the
// names of the model hosts point, and passes each connection to a socket file. On this machine, `openModelSockets`
// takes it from there to the real host. The connection stays encrypted from end to end.

import { chmodSync, readFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { join } from 'node:path';

function pass(from, options) {
  const to = connect(options);
  from.on('error', () => to.destroy()).on('close', () => to.destroy());
  to.on('error', () => from.destroy()).on('close', () => from.destroy());
  from.pipe(to).pipe(from);
}

/** Give each endpoint a socket file in `dir`. Returns a function that closes them. */
export function openModelSockets(dir, endpoints) {
  const servers = endpoints.map(({ host, port }, index) => {
    const path = join(dir, `${index}.sock`);
    const server = createServer((socket) => pass(socket, { host, port }));
    server.listen(path, () => chmodSync(path, 0o666));
    return server;
  });
  return () => { for (const server of servers) server.close(); };
}

if (process.argv[2] === 'relay') {
  const dir = process.argv[3];
  const endpoints = JSON.parse(readFileSync(join(dir, 'endpoints.json'), 'utf8'));
  await Promise.all(endpoints.map(({ address, port }, index) => new Promise((done) => {
    createServer((socket) => pass(socket, { path: join(dir, `${index}.sock`) })).listen(port, address, done);
  })));
  console.log('ready');
}
