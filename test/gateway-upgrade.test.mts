import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import test from 'node:test';
import { openLoopback, startGateway, type Gateway } from '../src/run/gateway.ts';

const listener = { id: 'ui', location: { file: 'sandbox.yaml' } };
const run = { id: 'upgrade-test', generation: 'one' };
const key = 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==';
interface Handshake {
  path?: string;
  method?: string;
  version?: string;
  protocol?: string;
  challenge?: string;
  extra?: string;
  head?: string;
}

async function upgrade(gateway: Gateway, {
  path = '/app', method = 'GET', version = '13', protocol = 'websocket', challenge = key, extra = '', head = '',
}: Handshake): Promise<string> {
  const client = connect(gateway.port, '127.0.0.1');
  client.setTimeout(5000, () => client.destroy(new Error('upgrade timed out')));
  try {
    client.write([
      method + ' ' + path + ' HTTP/1.1', 'Host: ' + new URL(gateway.origin).host,
      'Connection: Upgrade', 'Upgrade: ' + protocol, 'Sec-WebSocket-Version: ' + version,
      ...[challenge, extra].filter(Boolean), '', head,
    ].join('\r\n'));
    let data = '';
    for await (const chunk of client) {
      assert.ok(Buffer.isBuffer(chunk));
      data += chunk.toString();
      if (data.includes('\r\n\r\n') && (!head || data.endsWith('server:client'))) return data;
    }
    assert.fail('incomplete upgrade response');
  } finally {
    client.destroy();
  }
}

void test('upgrade checks route, origin and handshake before resolving a target', async t => {
  const resolved: string[] = [];
  const gateway = await startGateway(listener, [
    { listener: 'ui', target: 'plain', match: { kind: 'exact', path: '/plain' } },
    { listener: 'ui', target: 'app', match: { kind: 'prefix', path: '/app' }, websocket: true },
  ], run, undefined, target => { resolved.push(target); return undefined; }, AbortSignal.timeout(5000));
  t.after(() => gateway.close());
  for (const [request, status] of [
    [{ path: '/plain' }, 400], [{ path: '/none' }, 404], [{ extra: 'Origin: https://other.invalid' }, 403],
    [{ method: 'POST' }, 400], [{ version: '12' }, 400], [{ protocol: 'other' }, 400],
    [{ challenge: '' }, 400], [{ challenge: 'Sec-WebSocket-Key: invalid' }, 400],
    [{ extra: 'Content-Length: 1' }, 400], [{ extra: 'Transfer-Encoding: chunked' }, 400],
  ] as const) {
    const response = await upgrade(gateway, request);
    assert.equal(response.split(' ')[1], String(status), JSON.stringify(request));
    assert.doesNotMatch(response, /x-sbx-/i);
  }
  assert.deepEqual(resolved, []);
  assert.match(await upgrade(gateway, { extra: 'Origin: ' + gateway.origin }), /^HTTP\/1.1 503 /);
  assert.deepEqual(resolved, ['app']);
});

void test('upgrade validates upstream handshakes, ownership and data sent with both headers', async t => {
  const server = createServer();
  let current = true;
  server.on('upgrade', (req, socket) => {
    socket.on('error', () => socket.destroy());
    if (req.url === '/ordinary') return socket.end('HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n');
    if (req.url === '/lost') current = false;
    const protocol = req.url === '/invalid' ? 'other' : 'WebSocket';
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: ' + protocol +
      '\r\nX-Sbx-Run-Id: foreign\r\n\r\nserver:');
    socket.pipe(socket);
    return undefined;
  });
  const binding = await openLoopback(server);
  t.after(() => binding.close());
  const gateway = await startGateway(listener, [
    { listener: 'ui', target: 'error', match: { kind: 'exact', path: '/error' }, websocket: true },
    { listener: 'ui', target: 'app', match: { kind: 'prefix', path: '/' }, websocket: true },
  ], run, undefined, async target => {
    if (target === 'error') throw Object.assign(new Error('private'), { code: 'ENDPOINT_OWNERSHIP' });
    return { port: binding.port, current: () => current, failure: () => current ? undefined : 'ENDPOINT_OWNERSHIP' };
  }, AbortSignal.timeout(5000));
  t.after(() => gateway.close());
  const accepted = await upgrade(gateway, { head: 'client' });
  assert.match(accepted, /^HTTP\/1.1 101 /);
  assert.match(accepted, /x-sbx-run-id: upgrade-test/i);
  assert.doesNotMatch(accepted, /foreign/);
  for (const path of ['/ordinary', '/invalid']) assert.match(await upgrade(gateway, { path }), /^HTTP\/1.1 502 /);
  for (const path of ['/error', '/lost', '/stale']) {
    const response = await upgrade(gateway, { path });
    assert.match(response, /^HTTP\/1.1 503 /);
    assert.match(response, /x-sbx-error-code: ENDPOINT_OWNERSHIP/i);
    assert.doesNotMatch(response, /private/);
  }
});
