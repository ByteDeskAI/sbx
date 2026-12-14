import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { connect } from 'node:http2';
import { request as httpsRequest } from 'node:https';
import { tmpdir } from 'node:os';
import { checkServerIdentity, connect as createConnection } from 'node:tls';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { enrollTrust, reviewTrust } from '../src/trust/index.ts';

import type { ChildProcess } from 'node:child_process';
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import type { OutgoingHttpHeaders } from 'node:http2';
import type { RequestOptions } from 'node:https';
import type { TestContext } from 'node:test';
import { startGateway, openLoopback, requestOptions } from '../src/run/gateway.ts';
import { ready, listing, stored, removed, logs, failure, checks, echo } from './gateway-contracts.ts';

interface Exit { code: number | null; stderr: string; result: unknown }
interface Reply { status: number | undefined; headers: IncomingHttpHeaders; body: string }
type Prepare = (base: string, tree: string) => Promise<Buffer | void>;

const launcher = fileURLToPath(new URL('../bin/sbx.ts', import.meta.url));
const ref = (name: string) => '${' + name + '}';
const web = {
  run: 'native', workload: {}, argv: [process.execPath, 'serve.cjs'], endpoint: { port: 'auto' },
  probe: { kind: 'http', url: ref('services.lamp.origin') + '/ready', timeoutMs: 2_000 },
};
const prefix = (path: string, extra: { websocket?: boolean; stripPrefix?: boolean } = {}) => ({ listener: 'ui', match: { kind: 'prefix', path }, target: 'lamp', ...extra });
const plain = { instance: { listeners: { ui: {} } }, routes: { app: prefix('/') } };
const app = `
  const { createHash } = require('node:crypto');
  const { createServer } = require('node:http');
  const fs = require('node:fs');
  const server = createServer((req, res) => {
    if (req.url === '/wrong') {
      const { get } = require('node:http');
      get(fs.readFileSync('other-origin', 'utf8') + '/ready', (other) => {
        res.writeHead(other.statusCode, other.headers);
        other.pipe(res);
      }).on('error', () => res.writeHead(502).end());
      return;
    }
    res.setHeader('x-sbx-run-id', 'upstream-spoof');
    res.setHeader('Connection', 'x-hop-response');
    res.setHeader('x-hop-response', 'remove me');
    if (req.url === '/events') {
      res.setHeader('Content-Type', 'text/event-stream');
      res.write('data: first\\n\\n');
      const release = setInterval(() => {
        if (!fs.existsSync('release')) return;
        clearInterval(release);
        res.end('data: last\\n\\n');
      }, 20);
      res.on('close', () => {
        clearInterval(release);
        if (!res.writableEnded) fs.writeFileSync('disconnected', 'yes');
      });
      return;
    }
    if (req.url === '/auth') {
      const authorized = req.headers.authorization === 'Bearer ' + process.env.DIAL_PASS;
      res.statusCode = authorized ? 200 : 401;
      return res.end(authorized ? 'hello inventor' : 'sign in');
    }
    if (req.url === '/before') return res.end('received');
    if (req.url === '/appearance') return res.end(fs.readFileSync('dial.txt', 'utf8'));
    let body = '';
    req.on('data', (chunk) => {
      if (req.url === '/stream-body') res.write(chunk);
      body += chunk;
    });
    req.on('end', () => res.end(req.url === '/stream-body' ? undefined :
      JSON.stringify({ url: req.url, version: req.httpVersion, method: req.method, headers: req.headers, body })));
  });
  server.on('upgrade', (req, socket) => {
    if (req.url !== '/socket?dial=violet') return socket.destroy();
    const accept = createHash('sha1')
      .update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\\r\\nConnection: Upgrade\\r\\nUpgrade: websocket\\r\\n' +
      'Sec-WebSocket-Accept: ' + accept + '\\r\\n\\r\\n');
    socket.write(Buffer.from([0x81, 4, 100, 105, 97, 108]));
    socket.on('data', (data) => {
      if (data[0] === 0x88) socket.end(Buffer.from([0x88, 0]));
    });
  });
  server.listen(Number(process.env.SBX_PORT), '127.0.0.1');
`;

async function fixture(t: TestContext, data: object = {}, files: Record<string, string> = {}, prepare?: Prepare) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'workbench-gateway-')));
  const tree = join(base, 'tree');
  const store = join(base, 'runs');
  const grantStore = join(base, 'grants');
  const sessions: { child: ChildProcess; closed: Promise<Exit> }[] = [];
  t.after(async () => {
    try {
      for (const { child, closed } of sessions) {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
        await closed;
      }
      for (const name of (await readdir(store)).filter((file) => /^[a-f0-9-]{36}\.json$/.test(file))) {
        const run = stored(JSON.parse(await readFile(join(store, name), 'utf8')));
        assert.ok(run.processes.every(({ state }) => state === 'removed'), 'the supervisor drained its processes');
      }
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
  await Promise.all([tree, store, grantStore].map((path) => mkdir(path, { mode: 0o700 })));
  await writeFile(join(tree, 'sandbox.yaml'), JSON.stringify({
    apiVersion: 'sandbox/v1alpha1', source: { kind: 'overlay' },
    ...plain, services: { lamp: web }, ...data,
  }));
  for (const [name, content] of Object.entries({ 'serve.cjs': app, ...files })) {
    await writeFile(join(tree, name), content);
  }
  const extra = (await prepare?.(base, tree)) || undefined;
  const authority = { launcher, grantStore, executableDirs: [dirname(process.execPath)] };
  const review: unknown = await reviewTrust({ tree }, authority);
  assert.ok(review && typeof review === 'object' && 'reviewId' in review);
  const { reviewId } = review;
  assert.ok(typeof reviewId === 'string');
  await enrollTrust({ tree }, authority, reviewId);
  function command(...args: string[]) {
    const child = spawn(process.execPath, [launcher, ...args, '--tree', tree, '--run-store', store], {
      env: { HOME: base, TMPDIR: base }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const first = Promise.withResolvers<unknown>();
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (data: string) => {
      stdout += data;
      try { first.resolve(JSON.parse(stdout)); } catch {}
    });
    child.stderr.setEncoding('utf8').on('data', (data: string) => { stderr += data; });
    const watchdog = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    }, 30_000).unref();
    const closed = once(child, 'close').then(([code]: unknown[]): Exit => {
      assert.ok(code === null || typeof code === 'number');
      clearTimeout(watchdog);
      const result: unknown = stdout && JSON.parse(stdout);
      return { code, stderr, result };
    });
    sessions.push({ child, closed });
    return { ready: first.promise, closed };
  }
  return {
    tree, store, extra, command, start: () => command('up', '--grant-store', grantStore),
    async up() {
      const session = this.start();
      const result = ready(await Promise.race([
        session.ready, session.closed.then(({ code, stderr }) => assert.fail(`up exited ${code}: ${stderr}`)),
      ]));
      assert.equal(result.status, 'ready');
      assert.equal(result.listeners.length, 1);
      return { ...session, result, origin: result.listeners[0].origin };
    },
  };
}

function tlsFiles(base: string, tree: string, san = 'IP:127.0.0.1') {
  // Generate fresh P-256 keys without the variable prime search that can time out under load.
  // Node TLS rejects the explicit curve parameters and SHA-1 signatures some LibreSSL versions emit.
  const newKey = ['-sha256', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-pkeyopt', 'ec_param_enc:named_curve', '-nodes'];
  const env = { HOME: base, TMPDIR: base, OPENSSL_CONF: join(base, 'openssl.cnf') };
  const run = (...args: string[]) => execFileSync('/usr/bin/openssl', args, {
    cwd: tree, env, stdio: 'pipe', timeout: 5_000, maxBuffer: 1024 * 1024,
  });
  return (async () => {
    await writeFile(env.OPENSSL_CONF, '[req]\ndistinguished_name=req_dn\n[req_dn]\n');
    await writeFile(join(tree, 'extensions'), 'subjectAltName=' + san + '\nextendedKeyUsage=serverAuth\n');
    run('req', '-new', '-x509', ...newKey, '-days', '1', '-subj', '/CN=Invented dial CA',
      '-addext', 'basicConstraints=critical,CA:true', '-keyout', join(base, 'ca.key'), '-out', 'ca.pem');
    run('req', '-new', ...newKey, '-subj', '/CN=Invented dial', '-keyout', 'key.pem', '-out', 'request.pem');
    run('x509', '-sha256', '-req', '-in', 'request.pem', '-CA', 'ca.pem', '-CAkey', join(base, 'ca.key'), '-set_serial', '7',
      '-days', '1', '-extfile', 'extensions', '-out', 'cert.pem');
    return readFile(join(tree, 'ca.pem'));
  })();
}

const filesTLS = { cert: 'cert.pem', key: 'key.pem', ca: 'ca.pem' };

function reply(url: string, options: RequestOptions = {}, payload?: string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const send = url.startsWith('https:') ? httpsRequest : request;
    const req = send(url, { agent: false, signal: AbortSignal.timeout(3_000), ...options }, async (res) => {
      try {
        let body = '';
        for await (const chunk of res) body += chunk;
        resolve({ status: res.statusCode, headers: res.headers, body });
      } catch (error) { reject(error); }
    });
    req.on('error', reject);
    req.end(payload);
  });
}

void test('TLS gateway speaks HTTP/2 to the client and HTTP/1.1 upstream, with strict authority and route precedence', async (t) => {
  const f = await fixture(t, {
    instance: { listeners: { ui: { tls: filesTLS } } },
    routes: {
      app: prefix('/api/', { stripPrefix: true }),
      nested: prefix('/api/dials', { stripPrefix: true }),
      exact: { listener: 'ui', match: { kind: 'exact', path: '/api/dials/hide' }, reject: 451 },
    },
  }, {}, tlsFiles);
  const { origin, result } = await f.up();
  const client = connect(origin, { ca: f.extra });
  client.on('error', () => {});
  t.after(() => client.destroy());
  async function h2(headers: OutgoingHttpHeaders, body?: string) {
    const stream = client.request(headers);
    stream.setEncoding('utf8');
    const received = new Promise<IncomingHttpHeaders>((resolve, reject) => {
      stream.once('response', resolve).once('error', reject);
    });
    stream.end(body);
    const head = await received;
    let text = '';
    for await (const chunk of stream) text += chunk;
    return { head, text };
  }
  const response = await h2({ ':method': 'POST', ':path': '/api/dials/info?q=%2F&x=1&x=2',
    'x-forwarded-host': 'rival.invalid', forwarded: 'host=rival.invalid', 'x-sbx-run-id': 'fake' }, 'a streamed note');
  assert.equal(response.head[':status'], 200);
  assert.equal(response.head['x-sbx-run-id'], result.id);
  assert.equal(response.head['x-sbx-workload-token'], undefined);
  assert.equal(response.head['x-hop-response'], undefined);
  const backend = echo(JSON.parse(response.text));
  assert.equal(backend.url, '/info?q=%2F&x=1&x=2');
  assert.equal(backend.version, '1.1');
  assert.equal(backend.method, 'POST');
  assert.equal(backend.body, 'a streamed note');
  for (const name of ['x-forwarded-host', 'forwarded', 'x-sbx-run-id']) assert.equal(Object.hasOwn(backend.headers, name), false);
  assert.equal((await h2({ ':authority': 'rival.invalid', ':path': '/api' })).head[':status'], 421);
  assert.equal((await reply(origin + '/api', { ca: f.extra, servername: '',
    checkServerIdentity: (_name, cert) => checkServerIdentity('127.0.0.1', cert),
    headers: { host: 'rival.invalid' } })).status, 421);
  assert.equal((await h2({ ':path': '/api/dials/hide?stay=1' })).head[':status'], 451);
  assert.equal((await h2({ ':path': '/apiculture' })).head[':status'], 404);
  assert.equal(echo(JSON.parse((await h2({ ':path': '/api/dials?empty=' })).text)).url, '/?empty=');
  assert.equal(echo(JSON.parse((await h2({ ':path': '/api/other' })).text)).url, '/other');
});

function decoded(value: unknown): string {
  assert.ok(value instanceof Uint8Array);
  return new TextDecoder().decode(value);
}

void test('request bodies and response events arrive before either producer closes', async (t) => {
  const f = await fixture(t);
  const { origin } = await f.up();
  const events = await fetch(origin + '/events', { signal: AbortSignal.timeout(3_000) });
  assert.ok(events.body);
  const reader = events.body.getReader();
  try {
    assert.equal(decoded((await reader.read()).value), 'data: first\n\n');
    await writeFile(join(f.tree, 'release'), 'go');
    assert.equal(decoded((await reader.read()).value), 'data: last\n\n');
    assert.equal((await reader.read()).done, true);
  } finally {
    await reader.cancel();
  }
  await unlink(join(f.tree, 'release'));
  const cancelled = await fetch(origin + '/events', { signal: AbortSignal.timeout(3_000) });
  assert.ok(cancelled.body);
  const pending = cancelled.body.getReader();
  try {
    assert.equal(decoded((await pending.read()).value), 'data: first\n\n');
  } finally {
    await pending.cancel();
  }
  const deadline = Date.now() + 2_000;
  while (!(await readdir(f.tree)).includes('disconnected') && Date.now() < deadline) await delay(20);
  assert.equal(await readFile(join(f.tree, 'disconnected'), 'utf8'), 'yes');
  const sent = request(origin + '/stream-body', { method: 'POST', agent: false, signal: AbortSignal.timeout(3_000) });
  const response = new Promise<IncomingMessage>((resolve, reject) => {
    sent.once('response', resolve).once('error', reject);
  });
  try {
    sent.write('first');
    const stream = await response;
    const iterator = stream[Symbol.asyncIterator]();
    assert.equal(decoded((await iterator.next()).value), 'first');
    sent.end('last');
    assert.equal(decoded((await iterator.next()).value), 'last');
    assert.equal((await iterator.next()).done, true);
  } finally {
    sent.destroy();
  }
});

void test('explicit CA verifies the WebSocket TLS stream and a cross-origin upgrade is refused', async (t) => {
  const f = await fixture(t, {
    instance: { listeners: { ui: { hostLabel: 'violet', tls: { provider: {
      argv: [process.execPath, 'provider.cjs'], output: { cert: 'file', key: 'file', ca: 'file' },
    } } } } },
    routes: { app: prefix('/ws', { websocket: true, stripPrefix: true }) },
    checks: { trusted: { url: ref('listeners.ui.origin') + '/ws/ready', status: 200, bodyIncludes: '/ready' } },
  }, { 'provider.cjs': `
    const { copyFileSync, writeFileSync } = require('node:fs');
    const { join } = require('node:path');
    for (const file of ['cert.pem', 'key.pem', 'ca.pem']) copyFileSync(file, join(process.env.SBX_TLS_DIR, file));
    writeFileSync(process.env.SBX_TLS_OUTPUT, '{"cert":"cert.pem","key":"key.pem","ca":"ca.pem"}');
  ` }, (base, tree) => tlsFiles(base, tree, 'DNS:*.violet.localhost'));
  const { origin, result } = await f.up();
  const url = new URL(origin);
  assert.match(url.hostname, /^[a-f0-9-]+\.violet\.localhost$/);
  async function upgrade(webOrigin: string) {
    const socket = createConnection({ host: '127.0.0.1', port: Number(url.port), servername: url.hostname, ca: f.extra,
      ALPNProtocols: ['http/1.1'] });
    socket.setTimeout(3_000, () => socket.destroy(new Error('Upgrade timed out')));
    try {
      await once(socket, 'secureConnect');
      assert.equal(socket.authorized, true);
      socket.write('GET /ws/socket?dial=violet HTTP/1.1\r\nHost: ' + url.host + '\r\nOrigin: ' + webOrigin +
        '\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\n' +
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n');
      let bytes = Buffer.alloc(0);
      for await (const chunk of socket) {
        bytes = Buffer.concat([bytes, chunk]);
        if (bytes.includes('\r\n\r\n') && (webOrigin !== origin || bytes.subarray(-4).toString() === 'dial')) {
          return bytes;
        }
      }
      assert.fail('The upgrade ended without the expected response.');
    } finally {
      socket.destroy();
    }
  }
  const accepted = await upgrade(origin);
  assert.match(accepted.toString(), /^HTTP\/1\.1 101 /);
  assert.match(accepted.toString(), /sec-websocket-accept: s3pPLMBiTxaQ9kYGzzhZRbK\+xOo=/i);
  assert.equal(accepted.includes('x-sbx-workload-token'), false);
  assert.deepEqual([...accepted.subarray(-6)], [0x81, 4, 100, 105, 97, 108]);
  assert.match((await upgrade('https://rival.invalid')).toString(), /^HTTP\/1\.1 403 /);
  const check = await f.command('check', result.id).closed;
  assert.equal(check.code, 0, check.stderr);
  assert.equal(checks(check.result).checks[0].status, 'passed');
});

void test('port ownership serves an unmodified HTTP and WebSocket app through the gateway', async (t) => {
  const f = await fixture(t, {
    services: { lamp: { ...web, argv: [process.execPath, 'serve.cjs', ref('services.lamp.hostPort')] } },
    routes: { app: prefix('/', { websocket: true }) },
  }, {
    'serve.cjs': `
      const { createHash } = require('node:crypto');
      const { createServer } = require('node:http');
      const server = createServer((_req, res) => res.end('violet dial'));
      server.on('upgrade', (req, socket) => {
        const accept = createHash('sha1')
          .update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
        socket.write('HTTP/1.1 101 Switching Protocols\\r\\nConnection: Upgrade\\r\\nUpgrade: websocket\\r\\n' +
          'Sec-WebSocket-Accept: ' + accept + '\\r\\n\\r\\n');
        socket.write(Buffer.from([0x81, 4, 100, 105, 97, 108]));
      });
      server.listen(Number(process.argv[2]), '127.0.0.1');
    `,
  });
  const { origin, result } = await f.up();
  const response = await reply(origin);
  assert.equal(response.status, 200);
  assert.equal(response.body, 'violet dial');
  assert.equal(response.headers['x-sbx-run-id'], result.id);
  assert.equal(response.headers['x-sbx-run-generation'], result.generation);

  const socket = new WebSocket(origin.replace('http:', 'ws:') + '/socket');
  try {
    const message = await new Promise((resolve, reject) => {
      const signal = AbortSignal.timeout(3_000);
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      socket.addEventListener('message', ({ data }) => resolve(data), { once: true, signal });
      socket.addEventListener('error', reject, { once: true, signal });
    });
    assert.equal(message, 'dial');
  } finally {
    socket.close();
  }
});

void test('a certificate with the wrong name fails before the origin is advertised', async (t) => {
  const f = await fixture(t, { instance: { listeners: { ui: { tls: filesTLS } } } }, {},
    (base, tree) => tlsFiles(base, tree, 'DNS:rival.invalid'));
  const stopped = await f.start().closed;
  assert.equal(stopped.code, 1, stopped.stderr);
  const { error } = failure(JSON.parse(stopped.stderr));
  assert.equal(error.code, 'TLS_IDENTITY');
  assert.equal(error.step, 'ui');
});

void test('preflight refuses a build output that contains listener TLS files', async (t) => {
  const f = await fixture(t, {
    instance: { listeners: { ui: { tls: { cert: 'tls/cert.pem', key: 'tls/key.pem', ca: 'tls/ca.pem' } } } },
    jobs: { compile: { argv: [process.execPath, 'compile.cjs'], stage: 'build', inputs: ['dial.txt'],
      outputs: ['tls'], consumers: ['lamp'] } },
  }, { 'dial.txt': 'violet', 'compile.cjs': 'process.exit(7);' }, async (base, tree) => {
    await mkdir(join(tree, 'tls'));
    await tlsFiles(base, join(tree, 'tls'));
  });
  const stopped = await f.start().closed;
  assert.equal(stopped.code, 2, stopped.stderr);
  assert.match(failure(JSON.parse(stopped.stderr)).error.message, /build output cannot contain/);
  assert.deepEqual(await readdir(f.store), []);
});

// The reader validates the first visible file. Publish only complete JSON.
function issuerScript(values: { pass: string } | { number: string }): string {
  return `
    const { writeFileSync, renameSync } = require('node:fs');
    const target = process.env.SBX_FIXTURE_EXPORTS;
    const pending = target + '.pending';
    const values = ${JSON.stringify(values)};
    writeFileSync(pending, JSON.stringify(values), { mode: 0o600 });
    renameSync(pending, target);
    if (values.pass) console.log(values.pass);
    setInterval(() => {}, 1_000);
  `;
}

void test('bounded checks use owned identities and fixture exports without exposing synthetic credentials', async (t) => {
  const f = await fixture(t, {
    services: {
      lamp: { ...web, addEnv: { DIAL_PASS: ref('services.login.outputs.pass') } },
      login: { run: 'fake', replacement: 'issuer', workload: {} },
      issuer: {
        run: 'native', workload: {}, argv: [process.execPath, 'issuer.cjs'],
        outputs: { pass: { type: 'string', from: ref('fixture.pass'), sensitive: true } },
      },
    },
    checks: {
      anonymous: { url: ref('listeners.ui.origin') + '/auth', status: 401, bodyIncludes: 'sign in' },
      signedIn: { argv: [process.execPath, 'signed.cjs'], authenticated: true,
        environment: { DIAL_PASS: ref('services.login.outputs.pass'), DIAL_ORIGIN: ref('listeners.ui.origin') } },
      proxied: { url: ref('services.lamp.origin') + '/wrong', status: 200 },
      proxiedViaGateway: { url: ref('listeners.ui.origin') + '/wrong', status: 200 },
      timed: { argv: [process.execPath, 'wait.cjs'], timeoutMs: 250 },
    },
  }, {
    'issuer.cjs': issuerScript({ pass: 'invented-violet-pass' }),
    'signed.cjs': `
      fetch(process.env.DIAL_ORIGIN + '/auth', { headers: { authorization: 'Bearer ' + process.env.DIAL_PASS } })
        .then(async (res) => {
          if (res.status !== 200 || res.headers.get('x-sbx-run-id') !== process.env.SBX_RUN_ID ||
              await res.text() !== 'hello inventor') process.exitCode = 5;
          console.log(process.env.DIAL_PASS);
        }).catch(() => { process.exitCode = 6; });
    `,
    'wait.cjs': 'setInterval(() => {}, 1000);',
  });
  const started = await f.up();
  const other = await f.up();
  assert.notEqual(other.result.generation, started.result.generation);
  const lamp = other.result.endpoints.find(({ workload }) => workload === 'lamp');
  assert.ok(lamp);
  await writeFile(join(f.tree, 'other-origin'), lamp.origin);
  const { id } = started.result;
  const check = await f.command('check', id).closed;
  assert.equal(check.code, 1, check.stderr);
  assert.equal(checks(check.result).id, id);
  assert.deepEqual(checks(check.result).checks.map(({ id, status, code }) => [id, status, code]), [
    ['anonymous', 'passed', undefined], ['signedIn', 'passed', undefined],
    ['proxied', 'passed', undefined], ['proxiedViaGateway', 'passed', undefined], ['timed', 'failed', 'CHECK_TIMEOUT'],
  ]);
  assert.equal(checks(check.result).checks[0].actualStatus, 401);
  assert.equal(listing((await f.command('ls').closed).result).runs[0].status, 'ready');
  assert.doesNotMatch(JSON.stringify(check), /invented-violet-pass/);
  assert.doesNotMatch(logs((await f.command('logs', id).closed).result).text, /invented-violet-pass/);
  const down = await f.command('down', id).closed;
  assert.equal(down.code, 0, down.stderr);
  assert.ok(removed(down.result).record.processes.every(({ state }) => state === 'removed'));
  assert.equal((await started.closed).code, 0);
  await assert.rejects(reply(started.origin + '/ready'), { code: 'ECONNREFUSED' });
  assert.equal((await reply(other.origin + '/ready')).status, 200);
});

void test('invalid fixture exports stop consumers before launch', async (t) => {
  const f = await fixture(t, {
    services: {
      lamp: { ...web, addEnv: { DIAL: ref('services.issuer.outputs.number') } },
      issuer: { run: 'native', workload: {}, argv: [process.execPath, 'issuer.cjs'],
        outputs: { number: { type: 'number', from: ref('fixture.number') } } },
    },
  }, { 'issuer.cjs': issuerScript({ number: 'wrong' }) });
  const stopped = await f.start().closed;
  assert.equal(stopped.code, 1, stopped.stderr);
  const { error } = failure(JSON.parse(stopped.stderr));
  assert.equal(error.code, 'FIXTURE_EXPORT');
  assert.equal(error.step, 'issuer');
  assert.ok(error.runId);
  const record = stored(JSON.parse(await readFile(join(f.store, error.runId + '.json'), 'utf8')));
  assert.equal(record.processes.length, 1);
  assert.equal(record.processes[0]?.state, 'removed');
});

void test('a reload changes the upstream generation while the listener stays open', async (t) => {
  const f = await fixture(t, { services: { lamp: { ...web, watch: ['dial.txt'] } } }, { 'dial.txt': 'violet' });
  const started = await f.up();
  assert.equal((await reply(started.origin + '/appearance')).body, 'violet');
  await writeFile(join(f.tree, 'dial.txt'), 'indigo');
  const deadline = Date.now() + 7_000;
  let current;
  do {
    await delay(80);
    current = listing((await f.command('ls').closed).result).runs[0];
  } while (current.workloads.lamp?.generation === started.result.workloads.lamp.generation && Date.now() < deadline);
  assert.notEqual(current.workloads.lamp.generation, started.result.workloads.lamp.generation);
  assert.notEqual(current.endpoints[0].port, started.result.endpoints[0].port);
  assert.equal(current.listeners[0].origin, started.origin);
  assert.equal((await reply(started.origin + '/appearance')).body, 'indigo');
});

const listener = { id: 'ui', location: { file: 'sandbox.yaml' } };
const identity = { id: 'fixture', generation: 'one' };

void test('gateway refuses invalid TLS material before binding', async () => {
  await assert.rejects(startGateway(listener, [], identity, { cert: 'invalid', key: 'invalid', ca: 'invalid' },
    () => undefined, AbortSignal.timeout(3000)), { code: 'TLS_CONFIG', step: 'ui' });
});

void test('gateway routes locally and limits identity headers on refusals', async t => {
  const gateway = await startGateway(listener, [
    { listener: 'other', target: 'unused', match: { kind: 'prefix', path: '/' } },
    { listener: 'ui', target: 'missing', match: { kind: 'prefix', path: '/app' } },
    { listener: 'ui', target: 'old', match: { kind: 'exact', path: '/app/old' } },
    { listener: 'ui', target: 'failed', match: { kind: 'exact', path: '/app/failed' } },
    { listener: 'ui', target: 'reject', match: { kind: 'exact', path: '/app/deny' }, reject: 451 },
  ], identity, undefined, async target => {
    if (target === 'old') return { current: () => false, failure: () => 'ENDPOINT_OWNERSHIP', port: 0 };
    if (target === 'failed') throw new Error('private details');
    return undefined;
  }, AbortSignal.timeout(3000));
  t.after(() => gateway.close());
  for (const [path, status, id, error] of [
    ['//invalid', 400, undefined, undefined],
    ['/application', 404, identity.id, undefined],
    ['/app/deny?q=1', 451, identity.id, undefined],
    ['/app', 503, undefined, undefined],
    ['/app/old', 503, identity.id, 'ENDPOINT_OWNERSHIP'],
    ['/app/failed', 503, undefined, undefined],
  ] as const) {
    const response = await reply(gateway.origin + path);
    assert.equal(response.status, status, path);
    assert.equal(response.headers['x-sbx-run-id'], id, path);
    assert.equal(response.headers['x-sbx-error-code'], error, path);
    assert.equal(response.body, '');
  }
});

void test('loopback forwarding strips hop headers, preserves query bytes and rechecks target ownership', async t => {
  let current = true;
  let failure: string | undefined;
  const upstream = createServer((req, res) => {
    if (req.url === '/lost') {
      current = false;
      failure = 'ENDPOINT_OWNERSHIP';
    }
    if (req.url === '/reset') {
      req.socket.destroy();
      return;
    }
    res.writeHead(202, { connection: 'x-private', 'x-private': 'internal', 'x-sbx-run-id': 'other' });
    res.end([req.url, req.headers['x-private'], req.headers['x-forwarded-for']].join('|'));
  });
  const binding = await openLoopback(upstream);
  t.after(() => binding.close());
  const gateway = await startGateway(listener, [
    { listener: 'ui', target: 'app', match: { kind: 'prefix', path: '/app' }, stripPrefix: true },
  ], identity, undefined, () => ({
    port: binding.port, origin: 'http://127.0.0.1:' + binding.port, current: () => current, failure: () => failure,
  }), AbortSignal.timeout(3000));
  t.after(() => gateway.close());
  const base = gateway.origin + '/app';
  const response = await reply(base + '?q=%2F&x=', {
    headers: { connection: 'x-private', 'x-private': 'hidden', 'x-forwarded-for': 'not-forwarded' },
  });
  assert.equal(response.status, 202);
  assert.equal(response.headers['x-private'], undefined);
  assert.equal(response.headers['x-sbx-run-id'], identity.id);
  assert.equal(response.body, '/?q=%2F&x=||');
  assert.equal((await reply(base + '/reset')).status, 502);
  const lost = await reply(base + '/lost');
  assert.equal(lost.status, 503);
  assert.equal(lost.headers['x-sbx-error-code'], 'ENDPOINT_OWNERSHIP');
  assert.equal(lost.body, '');
});

void test('TLS options pin the loopback port and use the managed host for certificate identity', () => {
  const ip = requestOptions(new URL('https://127.0.0.1:8443/check'), { port: 443 });
  assert.equal(ip.servername, '');
  const managed = requestOptions(new URL('https://one.ui.localhost:8443/check?q=1'), { port: 9040, ca: 'test' });
  assert.deepEqual([managed.hostname, managed.port, managed.servername, managed.ca, managed.rejectUnauthorized, managed.path],
    ['127.0.0.1', 9040, 'one.ui.localhost', 'test', true, '/check?q=1']);
  const plain = requestOptions(new URL('http://one.ui.localhost/'), { port: 9040 });
  assert.equal(plain.servername, undefined);
  assert.equal(plain.ca, undefined);
});

void test('in-process TLS gateway validates its name and streams HTTP/2 bodies to loopback', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sbx-gateway-identity-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const ca = (await tlsFiles(root, root)).toString();
  const material = { ca, cert: await readFile(join(root, 'cert.pem'), 'utf8'), key: await readFile(join(root, 'key.pem'), 'utf8') };
  const signal = AbortSignal.timeout(12000);
  await assert.rejects(startGateway({ ...listener, hostLabel: 'wrong' }, [], identity, material, () => undefined, signal),
    { code: 'TLS_IDENTITY' });
  const upstream = await openLoopback(createServer((req, res) => req.pipe(res)));
  t.after(() => upstream.close());
  const gateway = await startGateway(listener, [{ listener: 'ui', target: 'test', match: { kind: 'prefix', path: '/' } }],
    identity, material, () => ({ port: upstream.port, current: () => true, failure: () => undefined }), signal);
  const client = connect(gateway.origin, { ca });
  t.after(async () => { client.destroy(); await gateway.close(); });
  const { httpAssertion } = await import('../src/run/checks.ts');
  const check: import('../src/checks/contracts.ts').HttpCheck = {
    id: 'secure', location: listener.location, environment: {}, references: [], argv: undefined,
    url: { kind: 'reference', phase: 'listener', target: 'ui', namespace: 'listeners',
      field: 'origin', path: 'listeners.ui.origin', type: 'string', domain: 'string' },
  };
  assert.deepEqual(await httpAssertion(check, { value: () => gateway.origin, argv: () => [] },
    () => gateway, signal, identity), { actualStatus: 200, expectedStatus: 200 });
  const stream = client.request({ ':method': 'POST', ':path': '/body' }, { signal });
  stream.end('echoed payload');
  let body = '';
  stream.setEncoding('utf8');
  for await (const chunk of stream) body += chunk;
  assert.equal(body, 'echoed payload');
  const wrong = client.request({ ':authority': 'wrong.invalid' }, { signal });
  const status = await new Promise<number | undefined>((resolve, reject) => {
    wrong.once('response', headers => resolve(headers[':status'])).once('error', reject);
    wrong.end();
  });
  wrong.resume();
  assert.equal(status, 421);
});

void test('a secure upstream never falls back to plaintext and binding failures are distinguished from TLS failures', async t => {
  const { Server } = await import('node:net');
  const signal = AbortSignal.timeout(5000);
  const bind = t.mock.method(Server.prototype, 'listen', function (this: InstanceType<typeof Server>) {
    queueMicrotask(() => this.emit('error', new Error('unavailable')));
    return this;
  });
  await assert.rejects(startGateway(listener, [], identity, undefined, () => undefined, signal),
    { code: 'LISTENER_BIND' });
  bind.mock.restore();
  let requests = 0;
  const plain = await openLoopback(createServer((_, response) => { requests++; response.end(); }));
  t.after(() => plain.close());
  const gateway = await startGateway(listener,
    [{ listener: 'ui', target: 'app', match: { kind: 'prefix', path: '/' } }], identity, undefined,
    () => ({ origin: 'https://127.0.0.1:' + plain.port, port: plain.port, current: () => true,
      failure: () => undefined }), signal);
  t.after(() => gateway.close());
  assert.equal((await reply(gateway.origin)).status, 502);
  assert.equal(requests, 0);
});
