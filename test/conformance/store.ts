import type { TestContext } from 'node:test';
interface Snapshot { status: string; summary?: { note: string } }
interface Store {
  id: string;
  save(record: object): Promise<void>;
  read(id: string): Promise<Snapshot>;
  ids(): Promise<string[]>;
  requestStop(id: string): Promise<void>;
  stopRequested(id: string): Promise<boolean>;
  lock<T>(id: string, effect: () => T | Promise<T>, create?: boolean): Promise<T>;
  workPath(id: string): string;
  saveIdentities(id: string, identities: object): Promise<void>;
  readIdentities(id: string): Promise<object>;
  removeIdentities(id: string): Promise<void>;
}
interface Family { kind: string; root: { path: string } }
interface Grant { policy: object; grantId: string }
interface Provider {
  type: string;
  openRuns(path: string, options: { roots: string[]; initialize?: boolean }): Promise<Store>;
  openGrants(path: string, roots: string[]): Promise<object>;
  readGrant(store: object, family: Family): Promise<Grant>;
  saveGrant(store: object, policy: object, id: string): Promise<unknown>;
  removeGrant(store: object, family: Family): Promise<string>;
}
interface Options { provider: Provider; crash?: typeof crashOnPublish; skip?: boolean | string }
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { digest } from '../../src/trust/identity.js';

/** Every method of the store contract in src/store/index.js. */
export const storeMethods = Object.freeze(['openRuns', 'openGrants', 'readGrant', 'saveGrant', 'removeGrant'] as const);

const mode = async (path: string) => (await stat(path)).mode & 0o777;

// Makes the step that publishes a finished file fail, as a crash at that moment would.
async function crashOnPublish(effect: () => Promise<unknown>) {
  const patched = (['rename', 'link'] as const).map((name) => [name, fs.promises[name]] as const);
  for (const [name] of patched) fs.promises[name] = async () => { throw Object.assign(new Error('Simulated crash'), { code: 'EIO' }); };
  syncBuiltinESMExports();
  try {
    return await effect();
  } finally {
    for (const [name, original] of patched) Reflect.set(fs.promises, name, original);
    syncBuiltinESMExports();
  }
}

/**
 * Registers the store port's conformance tests for one provider.
 *
 * @param {string} name Shown in test names.
 * @param {object} options
 * @param {object} options.provider The store, as registered in src/store/index.js.
 * @param {(effect: () => Promise<any>) => Promise<any>} [options.crash] Runs `effect` so that a write inside
 *   it stops before the new record is published. The default fails `rename` and `link`.
 */
export function storeConformance(name: string, { provider, crash = crashOnPublish, skip = false }: Options): void {
  void describe(`store conformance: ${name}`, { skip }, () => {
    async function stage(t: TestContext) {
      const base = await realpath(await mkdtemp(join(tmpdir(), 'sbx-store-conformance-')));
      t.after(() => rm(base, { recursive: true, force: true }));
      const tree = join(base, 'tree');
      await mkdir(tree, { mode: 0o700 });
      const directory = async (label: string) => {
        const path = join(base, label);
        await mkdir(path, { mode: 0o700 });
        return path;
      };
      const runs = async (label: string) => {
        const path = await directory(label);
        return { path, store: await provider.openRuns(path, { initialize: true, roots: [tree] }) };
      };
      const record = (store: Store, fields?: object) => ({
        version: 1, id: randomUUID(), storeId: store.id, generation: randomUUID(), tree, status: 'starting',
        createdAt: 1, expiresAt: null, engine: null, resources: [], processes: [], ...fields,
      });
      const policy = (grants: object, family: Family, fields?: object) => ({
        version: 1, family, launcher: { path: '/opt/sbx/bin/sbx.js' }, linkedRoots: [], executableDirs: [], store: grants,
        capabilities: [{ kind: 'lifetime', id: null, scope: { ttlSeconds: 60 } }], ...fields,
      });
      return { base, tree, directory, runs, record, policy };
    }

    void it('has a type and every method of the contract', () => {
      assert.match(provider.type, /^[a-z][a-z0-9-]{0,31}$/);
      for (const method of storeMethods) assert.equal(typeof provider[method], 'function', method);
    });

    void it('accepts only a private location outside the tree', async (t) => {
      const { base, tree, directory } = await stage(t);
      const open = (path: string, roots = [tree]) => provider.openRuns(path, { initialize: true, roots });
      await assert.rejects(open('relative/runs'), { code: 'RUN_STORE' });
      await assert.rejects(open(join(base, 'absent')), { code: 'RUN_STORE' });
      const shared = await directory('shared');
      await chmod(shared, 0o755);
      await assert.rejects(open(shared), { code: 'RUN_STORE' });
      await mkdir(join(tree, 'runs'), { mode: 0o700 });
      await assert.rejects(open(join(tree, 'runs')), { code: 'RUN_STORE' });
      await assert.rejects(provider.openGrants(shared, [tree]), { code: 'TRUST_STORE' });
      await assert.rejects(provider.openGrants(join(tree, 'runs'), [tree]), { code: 'TRUST_STORE' });
      await assert.rejects(provider.openGrants(join(base, 'absent'), [tree]), { code: 'TRUST_STORE' });
    });

    void it('keeps two run stores apart', async (t) => {
      const s = await stage(t);
      const [a, b] = [await s.runs('a'), await s.runs('b')];
      assert.match(a.store.id, /^[a-f0-9-]{36}$/);
      assert.notEqual(a.store.id, b.store.id);
      assert.equal((await provider.openRuns(a.path, { roots: [s.tree] })).id, a.store.id, 'a store keeps its ID');
      const run = s.record(a.store);
      await a.store.save(run);
      assert.deepEqual(await a.store.read(run.id), run);
      assert.deepEqual(await a.store.ids(), [run.id]);
      assert.deepEqual(await b.store.ids(), []);
      await assert.rejects(b.store.read(run.id), { code: 'RUN_NOT_FOUND' });
      // A record that names another store is refused, whether saved or copied in.
      await assert.rejects(async () => b.store.save(run), { code: 'RUN_RECORD_INVALID' });
      for (const file of (await readdir(a.path)).filter((entry) => entry.startsWith(run.id))) {
        await copyFile(join(a.path, file), join(b.path, file));
        await chmod(join(b.path, file), 0o600);
      }
      await assert.rejects(b.store.read(run.id), (error: unknown) => error instanceof Error && 'code' in error && typeof error.code === 'string' && ['RUN_RECORD_INVALID', 'RUN_NOT_FOUND'].includes(error.code));
    });

    void it('writes private files, and refuses a record that others could read or change', async (t) => {
      const s = await stage(t);
      const { path, store } = await s.runs('runs');
      const run = s.record(store);
      await store.lock(run.id, () => store.save(run), true);
      await store.requestStop(run.id);
      assert.equal(await store.stopRequested(run.id), true);
      const files = (await readdir(path)).filter((entry) => !entry.startsWith('.pending-'));
      assert.ok(files.length >= 2);
      for (const file of files) assert.equal(await mode(join(path, file)), 0o600, file);
      await mkdir(store.workPath(run.id), { mode: 0o700 });
      await store.saveIdentities(run.id, { lark: { username: 'lark' } });
      assert.equal(await mode(join(store.workPath(run.id), 'identities.json')), 0o600);
      assert.deepEqual(await store.readIdentities(run.id), { lark: { username: 'lark' } });
      await store.removeIdentities(run.id);
      await assert.rejects(store.readIdentities(run.id), { code: 'ENOENT' });
      const file = join(path, run.id + '.json');
      if (files.includes(run.id + '.json')) {
        await chmod(file, 0o644);
        await assert.rejects(store.read(run.id), { code: 'RUN_RECORD_INVALID' });
      }
    });

    void it('validates every record it saves or reads', async (t) => {
      const s = await stage(t);
      const { path, store } = await s.runs('runs');
      const run = s.record(store);
      await store.save(run);
      const malformed = [
        { version: 2 }, { status: 'paused' }, { tree: 'relative/tree' }, { generation: 'latest' }, { createdAt: 'today' },
        { storeId: randomUUID() }, { resources: 'none' }, { processes: [{ pid: -1, start: 'x', state: 'recorded' }] },
        { providers: { runtime: { instance: 'docker', type: 'Docker', version: null, options: {} } } },
        { resources: [{ kind: 'network', token: randomUUID(), name: 'any-name', logical: 'private', state: 'intent' }] },
      ];
      for (const fields of malformed) {
        await assert.rejects(async () => store.save({ ...run, ...fields }), { code: 'RUN_RECORD_INVALID' }, JSON.stringify(fields));
      }
      assert.deepEqual(await store.read(run.id), run, 'a refused save changes nothing');
      await assert.rejects(async () => store.read('../' + run.id), { code: 'INVALID_RUN_ID' });
      await assert.rejects(store.read(randomUUID()), { code: 'RUN_NOT_FOUND' });
      const file = join(path, run.id + '.json');
      if (await stat(file).catch(() => null)) {
        for (const text of ['{"version":1', JSON.stringify({ ...run, status: 'paused' }), JSON.stringify({ ...run, id: randomUUID() })]) {
          await writeFile(file, text, { mode: 0o600 });
          await assert.rejects(store.read(run.id), { code: 'RUN_RECORD_INVALID' });
        }
      }
    });

    void it('publishes a record whole or not at all, also when a write crashes', async (t) => {
      const s = await stage(t);
      const { path, store } = await s.runs('runs');
      const run = s.record(store);
      await store.save(run);
      const next = { ...run, status: 'ready', summary: { note: 'x'.repeat(64 * 1024) } };
      await assert.rejects(crash(() => store.save(next)));
      assert.deepEqual(await store.read(run.id), run, 'the last complete record is still there');
      assert.deepEqual(await store.ids(), [run.id]);
      // What a real crash leaves behind is never read as a record.
      await writeFile(join(path, '.pending-' + randomUUID()), JSON.stringify(next).slice(0, 100), { mode: 0o600 });
      assert.deepEqual(await store.ids(), [run.id]);
      assert.deepEqual(await store.read(run.id), run);
      // A reader that races a writer sees one whole version.
      const versions: Snapshot[] = [run, next];
      let writing = true;
      const writer = (async () => {
        for (let i = 0; i < 40; i++) await store.save(versions[i % 2] ?? run);
        writing = false;
      })();
      let reads = 0;
      while (writing) {
        const seen = await store.read(run.id);
        assert.ok(versions.some((version) => version.status === seen.status && seen.summary?.note === version.summary?.note));
        reads++;
      }
      await writer;
      assert.ok(reads > 0);
      await assert.rejects(async () => store.save({ ...run, summary: { note: 'x'.repeat(2 * 1024 * 1024) } }), { code: 'RUN_RECORD_LIMIT' });
      assert.deepEqual(await store.read(run.id), versions[1]);
    });

    void it('locks one run against every other holder, and leaves other runs free', async (t) => {
      const s = await stage(t);
      const { path, store } = await s.runs('runs');
      const [held, free] = [s.record(store), s.record(store)];
      const other = await provider.openRuns(path, { roots: [s.tree] });
      const order: string[] = [];
      const result = await store.lock(held.id, async () => {
        order.push('held');
        await assert.rejects(other.lock(held.id, () => order.push('intruder')), { code: 'RUN_BUSY' });
        await assert.rejects(store.lock(held.id, () => order.push('intruder')), { code: 'RUN_BUSY' });
        assert.equal(await other.lock(free.id, () => 'free', true), 'free');
        return 'done';
      }, true);
      assert.equal(result, 'done');
      assert.deepEqual(order, ['held']);
      assert.equal(await other.lock(held.id, () => 'released'), 'released');
      // A failed holder releases the lock too.
      await assert.rejects(store.lock(held.id, async () => { throw new Error('holder failed'); }), /holder failed/);
      assert.equal(await store.lock(held.id, () => 'again'), 'again');
      await assert.rejects(store.lock(randomUUID(), () => 'never created'));
    });

    void it('keeps grants private, whole and bound to their store', async (t) => {
      const s = await stage(t);
      const [first, second] = [await s.directory('grants-a'), await s.directory('grants-b')];
      const grants = await provider.openGrants(first, [s.tree]);
      assert.deepEqual(JSON.parse(JSON.stringify(grants)), grants, 'the handle is plain data a policy can pin');
      const family = { kind: 'directory', root: { path: s.tree } };
      await assert.rejects(provider.readGrant(grants, family), { code: 'TRUST_NOT_ENROLLED' });
      const policy = s.policy(grants, family);
      await provider.saveGrant(grants, policy, digest(policy));
      assert.deepEqual(await provider.readGrant(grants, family), { grantId: digest(policy), policy });
      await assert.rejects(provider.readGrant(grants, { ...family, kind: 'git' }), { code: 'TRUST_NOT_ENROLLED' });
      const [file] = (await readdir(first)).filter((entry) => !entry.startsWith('.'));
      if (file) {
        assert.equal(await mode(join(first, file)), 0o600);
        // Another store refuses the same grant, because the policy pins the store it was saved in.
        const elsewhere = await provider.openGrants(second, [s.tree]);
        await copyFile(join(first, file), join(second, file));
        await chmod(join(second, file), 0o600);
        await assert.rejects(provider.readGrant(elsewhere, family), { code: 'TRUST_STORE' });
        // An edited policy no longer matches its grant ID.
        const saved: unknown = JSON.parse(await readFile(join(first, file), 'utf8'));
        assert.ok(saved && typeof saved === 'object' && 'policy' in saved && saved.policy && typeof saved.policy === 'object' &&
          'capabilities' in saved.policy && Array.isArray(saved.policy.capabilities));
        saved.policy.capabilities.push({ kind: 'image', id: 'lamp', scope: { image: 'example.invalid/other' } });
        await writeFile(join(first, file), JSON.stringify(saved), { mode: 0o600 });
        await assert.rejects(provider.readGrant(grants, family), { code: 'TRUST_POLICY' });
        await assert.rejects(provider.removeGrant(grants, family), { code: 'TRUST_POLICY' });
        await writeFile(join(first, file), '{"grantId":', { mode: 0o600 });
        await assert.rejects(provider.readGrant(grants, family), { code: 'TRUST_POLICY' });
      }
      // A write that crashes leaves the earlier grant, and a new save replaces it whole.
      await provider.saveGrant(grants, policy, digest(policy));
      const wider = s.policy(grants, family, { executableDirs: ['/usr/bin'] });
      await assert.rejects(crash(() => provider.saveGrant(grants, wider, digest(wider))));
      assert.equal((await provider.readGrant(grants, family)).grantId, digest(policy));
      await provider.saveGrant(grants, wider, digest(wider));
      assert.equal((await provider.readGrant(grants, family)).grantId, digest(wider));
      assert.equal(await provider.removeGrant(grants, family), digest(wider));
      await assert.rejects(provider.readGrant(grants, family), { code: 'TRUST_NOT_ENROLLED' });
    });
  });
}
