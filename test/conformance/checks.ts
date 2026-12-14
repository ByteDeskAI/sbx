import type { TestContext } from 'node:test';
import { ChildProcess } from 'node:child_process';
import type { Value, Check, CheckHost, CheckRunner, CommandCheck, HttpCheck } from '../../src/checks/contracts.ts';
type Endpoint = NonNullable<Awaited<ReturnType<CheckHost['endpoint']>>>;
type Host = (signal: AbortSignal) => CheckHost;
interface Case {
  name: string; check: Check; host: Host; expect: string; timeoutMs?: number; bounded?: boolean;
  seen?(): string; sent?: string[]; unsent?: string[]; secrets?: string[];
}
interface Options { runner: CheckRunner; cases(t: TestContext): Promise<Case[]>; skip?: boolean | string }
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, it } from 'node:test';
import { runtimeValues } from '../../src/run/values.ts';

const resultKeys = ['code', 'exitCode', 'actualStatus', 'expectedStatus'];
const location = { file: 'sandbox.yaml', line: 1, column: 1 };
const literal = (value: string): Value => ({ kind: 'literal', type: 'string', value });
const identity = (field: string): Value => ({ kind: 'reference', path: 'identity.lark.' + field, namespace: 'identity', type: 'string', phase: 'identity', target: 'lark', field, domain: 'string' });
const origin = { kind: 'reference', path: 'lamp.origin', namespace: 'endpoint', type: 'string', phase: 'hostEndpoint', target: 'lamp', field: 'origin', domain: 'url' } as const;
const at = (path: string): Value => ({ kind: 'template', type: 'string', domain: 'url', parts: [origin, path] });
const bodyCanary = 'private-page-4815';

// The values of a run with one login and one native workload that has an endpoint.
function runValues(endpoint?: Endpoint) {
  const workloads = new Map([['lamp', { id: 'lamp', run: 'native', location, ports: [], environment: [], outputValues: {} }]]);
  const values = runtimeValues({ identities: ['lark'], inputs: {}, inventory: {tree: {root: '/fixture'}} }, workloads, new Map(endpoint ? [['lamp', [{ ...endpoint, host: '127.0.0.1' }]]] : []));
  const login: unknown = values.identities['lark'];
  assert.ok(login && typeof login === 'object' && 'password' in login && typeof login.password === 'string');
  const adapter: CheckHost['values'] = {
    value: (data, _check, at) => String(values.value(data, undefined, at)),
    argv: (args, caller) => values.argv(args, caller) ?? [],
  };
  return { values, adapter, workloads, password: login.password };
}

/**
 * Cases for the built-in `http` runner. A local server stands for the run's workload. It records
 * each request, so the suite can see what a check sent.
 */
export async function httpCases(t: TestContext): Promise<Case[]> {
  const requests: object[] = [];
  const server = createServer((request, response) => {
    requests.push({ method: request.method, url: request.url, headers: request.headers });
    if (request.url === '/slow') return;
    if (request.url === '/big') return void response.end(Buffer.alloc(2 * 1024 * 1024, 'x'));
    response.writeHead(request.url === '/ok' ? 200 : 503);
    response.end('a page that holds ' + bodyCanary);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  }));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const { port } = address;
  const endpoint = { protocol: 'tcp', host: '127.0.0.1', port, origin: `http://127.0.0.1:${port}` };
  const { adapter, workloads, password } = runValues(endpoint);
  const seen = () => JSON.stringify(requests);
  const host = (target: Endpoint | null = { ...endpoint, current: () => true }): Host => (signal) => ({
    values: adapter, workloads, signal, timeoutMs: 2_000, run: { id: 'run', generation: 'generation' },
    target: () => target ?? undefined, endpoint: async () => target ?? undefined,
    start: () => assert.fail('An HTTP check starts no process.'), wait: () => assert.fail('An HTTP check starts no process.'),
  });
  const check = (path: string, fields?: Partial<HttpCheck>) => ({ id: 'page', references: [], argv: undefined, url: at(path), environment: {}, location, ...fields });
  const base = { host: host(), secrets: [bodyCanary, password], seen, unsent: [password, 'authorization', 'cookie'] };
  return [
    { ...base, name: 'the expected status', check: check('/ok'), expect: 'passed', sent: ['"/ok"'] },
    { ...base, name: 'the expected status and text', check: check('/ok', { bodyIncludes: 'a page' }), expect: 'passed' },
    { ...base, name: 'another status', check: check('/missing'), expect: 'CHECK_STATUS' },
    { ...base, name: 'a body without the expected text', check: check('/ok', { bodyIncludes: 'absent text' }), expect: 'CHECK_BODY' },
    { ...base, name: 'a target that never answers', check: check('/slow'), expect: 'CHECK_TIMEOUT', bounded: true, timeoutMs: 300 },
    { ...base, name: 'a body over the size limit', check: check('/big', { bodyIncludes: 'y' }), expect: 'CHECK_BODY_LIMIT', bounded: true },
    { ...base, name: 'a target that is no longer this run\'s', check: check('/ok'), expect: 'CHECK_IDENTITY',
      host: host({ ...endpoint, current: () => false }) },
    { ...base, name: 'no target', check: check('/ok'), expect: 'CHECK_UNAVAILABLE', host: host(null) },
  ];
}

/** Cases for the built-in `command` runner. The host records each start and scripts each exit. */
export async function commandCases(): Promise<Case[]> {
  const { values, adapter, workloads, password } = runValues();
  const starts: object[] = [];
  const seen = () => JSON.stringify(starts);
  const host = (exit: Promise<number>, endpoint?: Endpoint): Host => (signal) => ({
    values: adapter, workloads, signal, timeoutMs: 2_000, run: { id: 'run', generation: 'generation' },
    target: () => assert.fail('A command check resolves no HTTP target.'), endpoint: async () => endpoint,
    // What a guarded process would receive: the argv and the environment the check declares.
    start: async (workload, argv) => {
      starts.push({ argv, env: values.environment(workload) });
      return { exit: exit.then(code => ({ code, signal: null })), closed: false, child: new ChildProcess(),
        identity: { pid: 1, start: 'fixture' }, drained: Promise.resolve() };
    },
    async wait(child) {
      const code = await Promise.race([child.exit, delay(60_000, undefined, { signal }).catch(() => undefined)]);
      return code && 'code' in code ? { code: code.code } : null;
    },
  });
  const check = (fields?: Partial<CommandCheck>) => ({ id: 'probe', references: [], url: undefined, argv: [literal('/usr/bin/probe'), literal('--once')], environment: {}, location, ...fields });
  const base = { host: host(Promise.resolve(0)), secrets: [password], seen, unsent: [password] };
  return [
    { ...base, name: 'exit 0', check: check(), expect: 'passed', sent: ['--once'] },
    { ...base, name: 'another exit code', check: check(), expect: 'CHECK_EXIT', host: host(Promise.resolve(3)) },
    { ...base, name: 'no exit by the deadline', check: check(), expect: 'CHECK_TIMEOUT', bounded: true, timeoutMs: 300,
      host: host(new Promise(() => {})) },
    { ...base, name: 'a declared login', expect: 'passed', unsent: [], sent: [password, 'lark@example.test', '"PASS"'],
      check: check({ argv: [literal('/usr/bin/probe'), identity('email')], environment: { PASS: identity('password') } }) },
    { ...base, name: 'a native target with no endpoint', expect: 'CHECK_UNAVAILABLE',
      check: check({ argv: [literal('/usr/bin/probe'), origin] }) },
  ];
}

/**
 * Registers the check port's conformance tests for one runner.
 *
 * @param {string} name Shown in test names.
 * @param {object} options
 * @param {object} options.runner The runner, as registered in src/checks/index.ts.
 * @param {(t: object) => Promise<object[]>} options.cases Makes the cases to run:
 * - `name`, and `check`: one compiled check.
 * - `host(signal)`: the `CheckHost` for it. The suite owns the deadline.
 * - `expect`: 'passed', or the code of the failure.
 * - `timeoutMs`: the deadline. Default 2000.
 * - `bounded`: true for a case that only ends because of the deadline or a size limit. One is required.
 * - `secrets`: text the target holds, which no result may repeat.
 * - `seen()`: everything the target received so far, as text. With it, `sent` lists text the check
 *   declares and must deliver, and `unsent` lists text it does not declare and must not deliver.
 */
export function checkConformance(name: string, { runner, cases, skip = false }: Options): void {
  void describe(`check conformance: ${name}`, { skip, timeout: 60_000 }, () => {
    // Runs one case the way the checks stage does: a deadline, and only the code of a thrown error.
    async function judge({ check, host, timeoutMs = 2_000 }: Case) {
      const deadline = AbortSignal.timeout(timeoutMs);
      const started = performance.now();
      let result;
      let thrown;
      try {
        result = await runner.run(check, host(deadline));
      } catch (error) {
        thrown = error instanceof Error ? error : undefined;
        const code = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : '';
        result = { code: /^(CHECK_|ENDPOINT_)/.test(code) ? code : deadline.aborted ? 'CHECK_TIMEOUT' : 'CHECK_UNAVAILABLE' };
      }
      return { result, thrown, elapsed: performance.now() - started, timeoutMs };
    }

    void it('has a type and a run method', () => {
      assert.match(runner.type, /^[a-z][a-z0-9-]{0,31}$/);
      assert.equal(typeof runner.run, 'function');
    });

    void it('answers pass or fail with a code, and repeats nothing it read', async (t) => {
      const list = await cases(t);
      assert.ok(list.some(({ expect }) => expect === 'passed') && list.some(({ expect }) => expect !== 'passed'));
      for (const item of list) {
        const { result, thrown } = await judge(item);
        assert.equal(result.code ?? 'passed', item.expect, item.name);
        assert.deepEqual(JSON.parse(JSON.stringify(result)), result, `${item.name}: a result is plain data`);
        for (const [field, value] of Object.entries(result)) {
          assert.ok(resultKeys.includes(field), `${item.name}: unexpected result field ${field}`);
          if (field === 'code') { assert.equal(typeof value, 'string'); assert.match(String(value), /^[A-Z][A-Z0-9_]*$/); }
          else assert.ok(Number.isInteger(value), `${item.name}: ${field} is a number`);
        }
        const said = JSON.stringify(result) + (thrown?.message ?? '');
        for (const secret of item.secrets ?? []) assert.ok(!said.includes(secret), `${item.name}: the result repeats what the target holds`);
      }
    });

    void it('stops at the deadline, and reads a bounded amount', async (t) => {
      const list = (await cases(t)).filter(({ bounded }) => bounded);
      assert.ok(list.length > 0, 'the cases include one that only a limit can end');
      for (const item of list) {
        const { result, elapsed, timeoutMs } = await judge(item);
        assert.equal(result.code, item.expect, item.name);
        assert.ok(elapsed < timeoutMs + 5_000, `${item.name}: ended ${Math.round(elapsed)} ms after it started`);
      }
    });

    void it('sends a credential only where the check declares it', async (t) => {
      const list = (await cases(t)).filter(({ seen }) => seen);
      assert.ok(list.length > 0, 'the cases include one that shows what the target received');
      for (const item of list) {
        assert.ok(item.seen);
        const before = item.seen().length;
        await judge(item);
        const received = item.seen().slice(before - 1);
        for (const text of item.sent ?? []) assert.ok(received.includes(text), `${item.name}: the declared ${text} is delivered`);
        for (const text of item.unsent ?? []) assert.ok(!received.toLowerCase().includes(text.toLowerCase()), `${item.name}: sent undeclared data`);
      }
    });
  });
}
