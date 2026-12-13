import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { connect } from 'node:http2';
import { request as httpsRequest } from 'node:https';
import { tmpdir } from 'node:os';
import { checkServerIdentity, connect as createConnection } from 'node:tls';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { enrollTrust, reviewTrust } from '../src/trust/index.js';

const launcher = fileURLToPath(new URL('../bin/sbx.js', import.meta.url));
const ref = (name) => '${' + name + '}';
const web = {
  run: 'native', workload: {}, argv: [process.execPath, 'serve.cjs'], endpoint: { port: 'auto' },
  probe: { kind: 'http', url: ref('services.lamp.origin') + '/ready', timeoutMs: 2_000 },
};
const prefix = (path, extra = {}) => ({ listener: 'ui', match: { kind: 'prefix', path }, target: 'lamp', ...extra });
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

async function fixture(t, data = {}, files = {}, prepare) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'workbench-gateway-')));
  const tree = join(base, 'tree');
  const store = join(base, 'runs');
  const grantStore = join(base, 'grants');
  const sessions = [];
  t.after(async () => {
    try {
      for (const { child, closed } of sessions) {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
        await closed;
      }
      for (const name of (await readdir(store)).filter((file) => /^[a-f0-9-]{36}\.json$/.test(file))) {
        const run = JSON.parse(await readFile(join(store, name), 'utf8'));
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
  const extra = await prepare?.(base, tree);
  const authority = { launcher, grantStore, executableDirs: [dirname(process.execPath)] };
  const { reviewId } = await reviewTrust({ tree }, authority);
  await enrollTrust({ tree }, authority, reviewId);
  function command(...args) {
    const child = spawn(process.execPath, [launcher, ...args, '--tree', tree, '--run-store', store], {
      env: { HOME: base, TMPDIR: base }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const first = Promise.withResolvers();
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (data) => {
      stdout += data;
      try { first.resolve(JSON.parse(stdout)); } catch {}
    });
    child.stderr.setEncoding('utf8').on('data', (data) => { stderr += data; });
    const watchdog = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    }, 30_000).unref();
    const closed = once(child, 'close').then(([code]) => {
      clearTimeout(watchdog);
      return { code, stderr, result: stdout && JSON.parse(stdout) };
    });
    sessions.push({ child, closed });
    return { ready: first.promise, closed };
  }
  return {
    tree, store, extra, command, start: () => command('up', '--grant-store', grantStore),
    async up() {
      const session = this.start();
      const result = await Promise.race([
        session.ready, session.closed.then(({ code, stderr }) => assert.fail(`up exited ${code}: ${stderr}`)),
      ]);
      assert.equal(result.status, 'ready');
      assert.equal(result.listeners.length, 1);
      return { ...session, result, origin: result.listeners[0].origin };
    },
  };
}

function tlsFiles(base, tree, san = 'IP:127.0.0.1') {
  // Generate fresh P-256 keys without the variable prime search that can time out under load.
  // Node TLS rejects the explicit curve parameters and SHA-1 signatures some LibreSSL versions emit.
  const newKey = ['-sha256', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-pkeyopt', 'ec_param_enc:named_curve', '-nodes'];
  const env = { HOME: base, TMPDIR: base, OPENSSL_CONF: join(base, 'openssl.cnf') };
  const run = (...args) => execFileSync('/usr/bin/openssl', args, {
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

function reply(url, options = {}, payload) {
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

test('TLS gateway speaks HTTP/2 to the client and HTTP/1.1 upstream, with strict authority and route precedence', async (t) => {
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
  async function h2(headers, body) {
    const stream = client.request(headers);
    stream.setEncoding('utf8');
    const received = once(stream, 'response');
    stream.end(body);
    const [head] = await received;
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
  const backend = JSON.parse(response.text);
  assert.equal(backend.url, '/info?q=%2F&x=1&x=2');
  assert.equal(backend.version, '1.1');
  assert.equal(backend.method, 'POST');
  assert.equal(backend.body, 'a streamed note');
  for (const name of ['x-forwarded-host', 'forwarded', 'x-sbx-run-id']) assert.equal(backend.headers[name], undefined);
  assert.equal((await h2({ ':authority': 'rival.invalid', ':path': '/api' })).head[':status'], 421);
  assert.equal((await reply(origin + '/api', { ca: f.extra, servername: '',
    checkServerIdentity: (_name, cert) => checkServerIdentity('127.0.0.1', cert),
    headers: { host: 'rival.invalid' } })).status, 421);
  assert.equal((await h2({ ':path': '/api/dials/hide?stay=1' })).head[':status'], 451);
  assert.equal((await h2({ ':path': '/apiculture' })).head[':status'], 404);
  assert.equal(JSON.parse((await h2({ ':path': '/api/dials?empty=' })).text).url, '/?empty=');
  assert.equal(JSON.parse((await h2({ ':path': '/api/other' })).text).url, '/other');
});

test('request bodies and response events arrive before either producer closes', async (t) => {
  const f = await fixture(t);
  const { origin } = await f.up();
  const events = await fetch(origin + '/events', { signal: AbortSignal.timeout(3_000) });
  const reader = events.body.getReader();
  try {
    assert.equal(new TextDecoder().decode((await reader.read()).value), 'data: first\n\n');
    await writeFile(join(f.tree, 'release'), 'go');
    assert.equal(new TextDecoder().decode((await reader.read()).value), 'data: last\n\n');
    assert.equal((await reader.read()).done, true);
  } finally {
    await reader.cancel();
  }
  await unlink(join(f.tree, 'release'));
  const cancelled = await fetch(origin + '/events', { signal: AbortSignal.timeout(3_000) });
  const pending = cancelled.body.getReader();
  try {
    assert.equal(new TextDecoder().decode((await pending.read()).value), 'data: first\n\n');
  } finally {
    await pending.cancel();
  }
  const deadline = Date.now() + 2_000;
  while (!(await readdir(f.tree)).includes('disconnected') && Date.now() < deadline) await delay(20);
  assert.equal(await readFile(join(f.tree, 'disconnected'), 'utf8'), 'yes');
  const sent = request(origin + '/stream-body', { method: 'POST', agent: false, signal: AbortSignal.timeout(3_000) });
  const response = once(sent, 'response');
  try {
    sent.write('first');
    const [stream] = await response;
    const iterator = stream[Symbol.asyncIterator]();
    assert.equal((await iterator.next()).value.toString(), 'first');
    sent.end('last');
    assert.equal((await iterator.next()).value.toString(), 'last');
    assert.equal((await iterator.next()).done, true);
  } finally {
    sent.destroy();
  }
});

test('explicit CA verifies the WebSocket TLS stream and a cross-origin upgrade is refused', async (t) => {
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
  async function upgrade(webOrigin) {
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
  assert.equal(check.result.checks[0].status, 'passed');
});

test('port ownership serves an unmodified HTTP and WebSocket app through the gateway', async (t) => {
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

test('a certificate with the wrong name fails before the origin is advertised', async (t) => {
  const f = await fixture(t, { instance: { listeners: { ui: { tls: filesTLS } } } }, {},
    (base, tree) => tlsFiles(base, tree, 'DNS:rival.invalid'));
  const stopped = await f.start().closed;
  assert.equal(stopped.code, 1, stopped.stderr);
  const { error } = JSON.parse(stopped.stderr);
  assert.equal(error.code, 'TLS_IDENTITY');
  assert.equal(error.step, 'ui');
});

test('preflight refuses a build output that contains listener TLS files', async (t) => {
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
  assert.match(JSON.parse(stopped.stderr).error.message, /build output cannot contain/);
  assert.deepEqual(await readdir(f.store), []);
});

test('bounded checks use owned identities and fixture exports without exposing synthetic credentials', async (t) => {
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
    'issuer.cjs': `
      require('node:fs').writeFileSync(process.env.SBX_FIXTURE_EXPORTS, JSON.stringify({ pass: 'invented-violet-pass' }));
      console.log('invented-violet-pass');
      setInterval(() => {}, 1_000);
    `,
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
  await writeFile(join(f.tree, 'other-origin'), other.result.endpoints.find(({ workload }) => workload === 'lamp').origin);
  const { id } = started.result;
  const check = await f.command('check', id).closed;
  assert.equal(check.code, 1, check.stderr);
  assert.equal(check.result.id, id);
  assert.deepEqual(check.result.checks.map(({ id, status, code }) => [id, status, code]), [
    ['anonymous', 'passed', undefined], ['signedIn', 'passed', undefined],
    ['proxied', 'passed', undefined], ['proxiedViaGateway', 'passed', undefined], ['timed', 'failed', 'CHECK_TIMEOUT'],
  ]);
  assert.equal(check.result.checks[0].actualStatus, 401);
  assert.equal((await f.command('ls').closed).result.runs[0].status, 'ready');
  assert.doesNotMatch(JSON.stringify(check), /invented-violet-pass/);
  assert.doesNotMatch((await f.command('logs', id).closed).result.text, /invented-violet-pass/);
  const down = await f.command('down', id).closed;
  assert.equal(down.code, 0, down.stderr);
  assert.ok(down.result.record.processes.every(({ state }) => state === 'removed'));
  assert.equal((await started.closed).code, 0);
  await assert.rejects(reply(started.origin + '/ready'), { code: 'ECONNREFUSED' });
  assert.equal((await reply(other.origin + '/ready')).status, 200);
});

test('invalid fixture exports stop consumers before launch', async (t) => {
  const f = await fixture(t, {
    services: {
      lamp: { ...web, addEnv: { DIAL: ref('services.issuer.outputs.number') } },
      issuer: { run: 'native', workload: {}, argv: [process.execPath, 'issuer.cjs'],
        outputs: { number: { type: 'number', from: ref('fixture.number') } } },
    },
  }, { 'issuer.cjs': `
    require('node:fs').writeFileSync(process.env.SBX_FIXTURE_EXPORTS, '{"number":"wrong"}');
    setInterval(() => {}, 1_000);
  ` });
  const stopped = await f.start().closed;
  assert.equal(stopped.code, 1, stopped.stderr);
  const { error } = JSON.parse(stopped.stderr);
  assert.equal(error.code, 'FIXTURE_EXPORT');
  assert.equal(error.step, 'issuer');
  const record = JSON.parse(await readFile(join(f.store, error.runId + '.json'), 'utf8'));
  assert.equal(record.processes.length, 1);
  assert.equal(record.processes[0].state, 'removed');
});

test('a reload changes the upstream generation while the listener stays open', async (t) => {
  const f = await fixture(t, { services: { lamp: { ...web, watch: ['dial.txt'] } } }, { 'dial.txt': 'violet' });
  const started = await f.up();
  assert.equal((await reply(started.origin + '/appearance')).body, 'violet');
  await writeFile(join(f.tree, 'dial.txt'), 'indigo');
  const deadline = Date.now() + 7_000;
  let current;
  do {
    await delay(80);
    current = (await f.command('ls').closed).result.runs[0];
  } while (current.workloads.lamp?.generation === started.result.workloads.lamp.generation && Date.now() < deadline);
  assert.notEqual(current.workloads.lamp.generation, started.result.workloads.lamp.generation);
  assert.notEqual(current.endpoints[0].port, started.result.endpoints[0].port);
  assert.equal(current.listeners[0].origin, started.origin);
  assert.equal((await reply(started.origin + '/appearance')).body, 'indigo');
});
