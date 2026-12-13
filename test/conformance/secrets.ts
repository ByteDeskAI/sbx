import type { TestContext } from 'node:test';
import type { Owned } from '../../src/conformance/runtime-contracts.ts';
type Random = (bytes: number) => Buffer;
type FileEntry = [string, string];
interface Login { email: string; username: string; password: string }
interface Spec { id: string; bytes: number; encoding: string }
interface Opened { value(spec: Spec): string; login(id: string): Login }
interface Source { type: string; open(options?: { random: Random }): Opened }
interface Options { source: Source; skip?: boolean | string }
interface Ready { id: string; status: string }
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { compilePlan } from '../../src/plan/compiler.js';
import { planReport } from '../../src/plan/report.js';
import { readRunLogins } from '../../src/run/logins.js';
import { readRunLog } from '../../src/run/logs.js';
import { listRuns, runWorkloads } from '../../src/run/runtime.js';
import { readRunStatus } from '../../src/run/status.js';
import { enrollTrust, reviewTrust } from '../../src/trust/index.js';
import { FakeEngine, withTripwires } from './fakes.ts';

const launcher = fileURLToPath(new URL('../../bin/sbx.js', import.meta.url));
const ref = (name: string) => '$' + '{' + name + '}';
const key = { id: 'ledger-key', bytes: 16, encoding: 'hex' };
const token = { id: 'gate-token', bytes: 12, encoding: 'base64url' };

/** Repeatable entropy for a secret source: the same seed gives the same bytes in the same order. */
export function entropy(seed: string): Random {
  let count = 0;
  return (bytes) => {
    const blocks = [];
    for (let size = 0; size < bytes; size += 32) blocks.push(createHash('sha256').update(`${seed}:${count++}`).digest());
    return Buffer.concat(blocks).subarray(0, bytes);
  };
}

// The values one opened source gives when it is asked in a fixed order.
const sample = (opened: Opened): [Login, string, Login, string, string] => [opened.login('lark'), opened.value(key), opened.login('wren'), opened.value(token), opened.value(key)];

async function filesUnder(directory: string): Promise<FileEntry[]> {
  const found: FileEntry[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) found.push(...await filesUnder(path));
    else found.push([path, await readFile(path, 'latin1')]);
  }
  return found;
}

// One approved tree. `ledger` is given a generated value and a login. `crier` is given nothing.
async function stage(t: TestContext) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'sbx-secret-conformance-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const tree = join(base, 'tree');
  const store = join(base, 'runs');
  const authority = { launcher, grantStore: join(base, 'grants') };
  await Promise.all([tree, store, authority.grantStore].map((path) => mkdir(path, { mode: 0o700 })));
  await writeFile(join(tree, 'compose.yaml'), 'services:\n  ledger:\n    image: example.invalid/ledger:9\n' +
    '    environment: [LEDGER_KEY]\n  crier:\n    image: example.invalid/crier:1\n');
  await writeFile(join(tree, 'sandbox.yaml'), JSON.stringify({
    apiVersion: 'sandbox/v1alpha1', identities: { lark: {} },
    services: { ledger: { addEnv: { LOGIN_PASS: ref('identities.lark.password'), LOGIN_MAIL: ref('identities.lark.email') } } },
    environment: [{ services: 'ledger', generate: { LEDGER_KEY: key } }],
  }));
  const review: unknown = await reviewTrust({ tree }, authority);
  assert.ok(review && typeof review === 'object' && 'reviewId' in review && typeof review.reviewId === 'string');
  await enrollTrust({ tree }, authority, review.reviewId);
  return { tree, store, authority, review };
}

/**
 * Registers the secret port's conformance tests for one source. The last test starts a run on an
 * in-memory engine, with this source in place of the built-in one, and searches everything the run
 * writes for the values the source made.
 *
 * @param {string} name Shown in test names.
 * @param {object} options
 * @param {object} options.source The source, as registered in src/secrets/index.js.
 */
export function secretConformance(name: string, { source, skip = false }: Options): void {
  void describe(`secret conformance: ${name}`, { skip, timeout: 60_000 }, () => {
    void it('has a type, and opens a set of run secrets', () => {
      assert.match(source.type, /^[a-z][a-z0-9-]{0,31}$/);
      const opened = source.open();
      assert.equal(typeof opened.value, 'function');
      assert.equal(typeof opened.login, 'function');
    });

    void it('gives the same values for the same entropy, and other values for other entropy', () => {
      const first = sample(source.open({ random: entropy('one') }));
      assert.deepEqual(sample(source.open({ random: entropy('one') })), first);
      const other = sample(source.open({ random: entropy('two') }));
      assert.notEqual(other[0].password, first[0].password);
      assert.notEqual(other[1], first[1]);
      assert.notEqual(other[3], first[3]);
    });

    void it('keeps one value for an ID during a run, and gives each ID and each run its own', () => {
      const opened = source.open();
      const [lark, ledger, wren, gate, again] = sample(opened);
      assert.equal(again, ledger, 'the same ID gives the same value');
      assert.match(ledger, /^[a-f0-9]{32}$/, '16 bytes as hex');
      assert.match(gate, /^[A-Za-z0-9_-]{16}$/, '12 bytes as base64url');
      assert.equal(new Set([ledger, gate, lark.password, wren.password]).size, 4, 'every key has its own value');
      assert.notEqual(opened.value({ ...key, id: 'other-key' }), ledger);
      for (const [id, login] of [['lark', lark], ['wren', wren]] as const) {
        assert.deepEqual(Object.keys(login).sort(), ['email', 'password', 'username']);
        assert.equal(login.username, id);
        assert.equal(login.email, id + '@example.test', 'a test login uses a reserved test domain');
        assert.ok(login.password.length >= 32, 'a password holds at least 24 bytes');
      }
      const next = sample(source.open());
      assert.notEqual(next[1], ledger, 'a new run has new values');
      assert.notEqual(next[0].password, lark.password);
    });

    void it('makes values without a network or a process', async () => {
      assert.deepEqual(await withTripwires(async () => { sample(source.open()); }), []);
    });

    void it('keeps its values out of the plan, the grant, reports, the journal, events and logs', async (t) => {
      const f = await stage(t);
      const made: { values: string[]; passwords: string[] } = { values: [], passwords: [] };
      const opened = source.open({ random: entropy('planted') });
      // Records what the source hands the core, in whatever order the core asks.
      const secrets: Opened = {
        value(spec) {
          const value = opened.value(spec);
          made.values.push(value);
          return value;
        },
        login(id) {
          const login = opened.login(id);
          made.passwords.push(login.password);
          return login;
        },
      };
      const all = () => [...new Set([...made.values, ...made.passwords])];
      const clean = (label: string, text: string) => {
        for (const secret of all()) assert.ok(!String(text).includes(secret), `${label} holds a secret value`);
      };
      // An engine whose workload output repeats every password, as a careless program would.
      class LoudEngine extends FakeEngine {
        override async logs(id: string, expected: Owned): Promise<string> {
          await super.logs(id, expected);
          return 'crier says ' + made.passwords.join(' ') + '\n';
        }
      }
      const engine = new LoudEngine();
      const stop = new AbortController();
      const ready = Promise.withResolvers<Ready>();
      const running = runWorkloads({ tree: f.tree }, f.authority,
        { store: f.store, engine, secrets, signal: stop.signal, onReady: ready.resolve });
      void running.catch(ready.reject);
      let id: string;
      try {
        const result = await ready.promise;
        ({ id } = result);
        assert.equal(result.status, 'ready');
        assert.equal(made.passwords.length, 1);
        assert.equal(made.values.length, 1);
        assert.equal(all().length, 2);

        // The workload that names the values gets them. The other workload gets none.
        const env = (logical: string): unknown => {
          const item = [...engine.objects.values()].find(({ kind, intent }) =>
          kind === 'container' && intent.network?.aliases?.[0] === logical);
          assert.ok(item && 'env' in item.intent);
          return item.intent.env;
        };
        assert.deepEqual(env('ledger'), { LEDGER_KEY: made.values[0], LOGIN_PASS: made.passwords[0], LOGIN_MAIL: 'lark@example.test' });
        clean('the other workload', JSON.stringify(env('crier')));

        // A plan and a grant hold the request for a value, never the value.
        const plan: unknown = await compilePlan({ tree: f.tree });
        assert.ok(JSON.stringify(plan).includes('"id":"ledger-key"'));
        clean('the plan', JSON.stringify(plan));
        clean('the plan report', JSON.stringify(planReport(plan, true)));
        clean('the trust review', JSON.stringify(f.review));
        for (const [path, text] of await filesUnder(f.authority.grantStore)) clean(path, text);

        clean('the ready report', JSON.stringify(result));
        const scope = { store: f.store, tree: f.tree, id };
        clean('ls', JSON.stringify(await listRuns(scope)));
        clean('status', JSON.stringify(await readRunStatus(scope)));
        clean('logs', JSON.stringify(await readRunLog(scope)));
        const identities = join(f.store, id + '.work', 'identities.json');
        const stored = await filesUnder(f.store);
        assert.ok(stored.some(([path]) => path.endsWith('.events.jsonl')) && stored.some(([path]) => path.endsWith(id + '.json')));
        for (const [path, text] of stored) if (path !== identities) clean(path, text);

        // Only `logins` shows a test login, from a private file.
        assert.equal((await stat(identities)).mode & 0o777, 0o600);
        const logins = await readRunLogins(scope);
        assert.deepEqual(logins.identities, { lark: { username: 'lark', email: 'lark@example.test', password: made.passwords[0] } });
        for (const value of made.values) assert.ok(!JSON.stringify(logins).includes(value), 'logins shows no generated value');
      } finally {
        stop.abort();
        await running.catch(() => {});
      }
      // Cleanup removes the login file. The captured output had the password cut out.
      const left = await filesUnder(f.store);
      for (const [path, text] of left) clean(path, text);
      assert.ok(left.find(([path]) => path.endsWith(id + '.log'))?.[1].includes('crier says [redacted]'));
      await assert.rejects(readRunLogins({ store: f.store, tree: f.tree, id }), { code: 'RUN_LOGINS_UNAVAILABLE' });
    });
  });
}
