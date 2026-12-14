import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { automaticPort, problem, probeEndpoint, untilReady, validateProbe, workloadHealth } from '../src/run/probes.ts';

type Workload = Parameters<typeof validateProbe>[0];
type Probe = NonNullable<Workload['probe']>;
const location = {file:'sandbox.yaml',line:7};
const tcp = {protocol:'tcp',target:8080,published:'auto',bind:'127.0.0.1',location} as const;
const udp = {...tcp,protocol:'udp'};
const service: Workload = {
  origin:'overlay',role:'long-running',rule:undefined,reason:undefined,replacement:undefined,
  active:true,environment:[],storage:[],dependencies:[],references:[],replaced:[],
  id: 'worker', run: 'container', location, ports:[tcp],
};
const values = { identities:{}, secrets:[],environment:()=>({}),argv: () => ['probe', '--ready'], value: () => 'ready' };
const origin = { kind: 'reference', phase: 'containerEndpoint', target: service.id, namespace:'services',field:'origin',path:'services.worker.origin',type:'string',domain:'url' } as const;
const http: Probe = { kind: 'http', url: origin };
const unsupported = { code: 'RUN_UNSUPPORTED', location: service.location };

void test('Compose health commands retain exact nanoseconds and reject unsupported representations', () => {
  validateProbe(service);
  assert.equal(workloadHealth(service), undefined);
  for (const probe of [{ disabled: true }, { test: ['NONE'] }, http] satisfies Probe[]) {
    validateProbe({ ...service, probe });
    assert.equal(workloadHealth({ ...service, probe }), undefined);
  }
  const command: Workload = { ...service, probe: { kind: 'argv', argv: ['probe','--ready'].map(value => ({kind:'literal' as const, type:'string' as const, value})) } };
  assert.throws(() => workloadHealth(command), unsupported);
  assert.deepEqual(workloadHealth(command, values), { argv: ['probe', '--ready'], interval: 1e9, timeout: 1e9, retries: 3 });
  const argv = ['CMD', 'probe', 'two words'];
  assert.deepEqual(workloadHealth({ ...service, probe: { test: argv } }),
    { argv: ['probe', 'two words'], interval: 1e9, timeout: 1e9 });
  assert.deepEqual(workloadHealth({ ...service, probe: {
    test: argv, interval: '1h2m3s', timeout: '0.25s', startInterval: '1ms2us3µs4ns', startPeriod: '0s', retries: 0,
  } }), { argv: ['probe', 'two words'], interval: 3723e9, timeout: 250e6, startInterval: 1005004, startPeriod: 0, retries: 0 });
  for (const interval of ['infinite', '1w', '1s trailing', '0.1ns', '999999999h']) {
    assert.throws(() => validateProbe({ ...service, probe: { test: argv, interval } }), unsupported);
  }
  for (const probe of [{}, { test: [] }, { test: ['CMD-SHELL', 'probe'] }]) {
    assert.throws(() => validateProbe({ ...service, probe }), unsupported);
    assert.throws(() => workloadHealth({ ...service, probe }), unsupported);
  }
});

void test('HTTP probes reference their own endpoint and TCP probes require one container TCP port', () => {
  for (const phase of ['hostEndpoint', 'containerEndpoint'] as const) {
    validateProbe({ ...service, probe: { kind: 'http', url: { ...origin, phase } } });
  }
  for (const url of [{ ...origin, target: 'another' }, { ...origin, phase: 'identity' as const },
    { kind: 'template',type:'string',domain:'url', parts: ['http://localhost'] }] satisfies import('../src/plan/contracts.ts').Value[]) {
    assert.throws(() => validateProbe({ ...service, probe: { kind: 'http', url } }), unsupported);
  }
  const probe = { kind: 'tcp' } as const;
  for (const ports of [[], [udp], [...service.ports, ...service.ports]]) {
    assert.throws(() => validateProbe({ ...service, probe, ports }), unsupported);
    validateProbe({ ...service, run: 'native', probe, ports });
  }
  validateProbe({ ...service, probe, ports: [...service.ports, udp] });
});

void test('readiness uses only the assigned loopback origin and accepts 2xx without following redirects', async t => {
  const paths: string[] = [];
  const server = createServer((request, response) => {
    paths.push(request.url ?? '');
    response.writeHead(request.url === '/ready' ? 204 : 302, { location: '/ready' });
    response.end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const endpoint = { port: address.port, origin: 'http://127.0.0.1:' + address.port };
  const signal = AbortSignal.timeout(15_000);
  const page = { ...service, probe: http };
  assert.equal(await probeEndpoint(page, {}, values, signal), null);
  for (const invalid of [{ port: endpoint.port }, { ...endpoint, origin: 'invalid' },
    { ...endpoint, origin: 'http://localhost:' + address.port }, { ...endpoint, origin: endpoint.origin + '/other' }]) {
    assert.equal(await probeEndpoint(page, { endpoint: invalid }, values, signal), 'PROBE_IDENTITY');
  }
  const template: Workload = { ...service, probe: { kind: 'http', url: {
    kind: 'template',type:'string',domain:'url', parts: [origin, '/', { phase:'input',target:undefined,path:'inputs.path',field:'path',namespace:'inputs',type:'string',domain:'string' }],
  } } };
  assert.equal(await probeEndpoint(service, { endpoint }, values, signal), null);
  assert.equal(await probeEndpoint(page, { endpoint }, values, signal), 'PROBE_FAILED');
  assert.equal(await probeEndpoint(template, { endpoint }, values, signal), null);
  for (const workload of [page, service]) {
    assert.equal(await probeEndpoint(workload, { endpoint }, values, AbortSignal.abort()), 'PROBE_FAILED');
  }
  const secure = { ...endpoint, origin: 'https://127.0.0.1:' + endpoint.port };
  assert.equal(await probeEndpoint(page, { endpoint: secure }, values, signal), 'PROBE_FAILED');
  assert.deepEqual(paths, ['/', '/ready']);
});

void test('readiness stops on cancellation, terminal results and deadlines and retries transient failure', async () => {
  const signal = AbortSignal.timeout(15_000);
  let calls = 0;
  const retry = problem('PROBE_FAILED', service.id);
  const check = async (attempt: AbortSignal) => {
    assert.ok(!attempt.aborted);
    return ++calls === 1 ? retry : null;
  };
  await assert.rejects(untilReady(check, service.id, AbortSignal.abort(), 100), { name: 'AbortError' });
  assert.equal(calls, 0);
  await untilReady(check, service.id, signal, 10_000);
  assert.equal(calls, 2);
  for (const code of ['WORKLOAD_EXITED', 'RESOURCE_MISSING'] as const) {
    const failure = problem(code, service.id, 7);
    await assert.rejects(untilReady(async () => failure, service.id, signal, 10_000), { code, step: service.id, exitCode: 7 });
  }
  await assert.rejects(untilReady(async () => retry, service.id, signal, 0), error => error === retry);
  await assert.rejects(untilReady(async () => retry, service.id, signal, 10_000, ['PROBE_FAILED']), error => error === retry);
});

void test('loopback allocation retries exclusions and gives up after five consecutive collisions', async () => {
  class Exclusions extends Set<number> {
    attempts = 0;
    override has(port: number): boolean {
      assert.ok(Number.isInteger(port) && port > 0);
      this.attempts++;
      return true;
    }
  }
  const excluded = new Exclusions();
  await assert.rejects(automaticPort(excluded), { code: 'PORT_ALLOCATION' });
  assert.equal(excluded.attempts, 5);
  assert.ok(await automaticPort(new Set()) > 0);
});
