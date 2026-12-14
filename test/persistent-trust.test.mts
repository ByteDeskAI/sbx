interface Review { reviewId: string; capabilities: unknown[] }
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkTrust, enrollTrust, reviewTrust } from '../src/trust/index.ts';
import { builtinProviders } from '../src/wiring/index.ts';

void test('retention has a separate grant scoped to one project, profile and runtime binding', async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'sbx-retention-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const tree = join(base, 'tree');
  const grantStore = join(base, 'grants');
  await mkdir(tree);
  await mkdir(grantStore, { mode: 0o700 });
  const authority = {
    grantStore, providers: builtinProviders(), launcher: fileURLToPath(new URL('../bin/sbx.ts', import.meta.url)),
  };
  const options = { tree, profile: 'local' };
  const denied = { code: 'TRUST_PERSISTENT_VOLUME' };
  /** @param {'persistent'|'run'} lifecycle @param {boolean} [readOnly] @returns {Promise<void>} */
  const overlay = (lifecycle: 'persistent' | 'run', readOnly = false) => writeFile(join(tree, 'sandbox.yaml'), JSON.stringify({
    apiVersion: 'sandbox/v1alpha2', source: { kind: 'overlay' },
    services: { db: { run: 'container', workload: { image: 'example.invalid/db:1' },
      storage: [{ source: 'data', target: '/data', lifecycle, readOnly }] } },
    profiles: { local: { services: ['db'] }, other: { services: ['db'] } },
  }));
  async function inspect(): Promise<Review> {
    const result: unknown = await reviewTrust(options, authority);
    assert.ok(result && typeof result === 'object' && 'reviewId' in result && typeof result.reviewId === 'string' &&
      'capabilities' in result && Array.isArray(result.capabilities));
    return { reviewId: result.reviewId, capabilities: result.capabilities };
  }
  await overlay('run');
  await enrollTrust(options, authority, (await inspect()).reviewId);
  await overlay('persistent', true);
  await assert.rejects(checkTrust(options, authority), denied);
  const review = await inspect();
  const grant = review.capabilities.find(row => row && typeof row === 'object' && 'kind' in row && row.kind === 'persistentVolume');
  assert.deepEqual(grant, {
    kind: 'persistentVolume', id: 'db', detail: '[redacted]',
    scope: { project: tree, profile: 'local', provider: 'docker', instance: 'docker',
      source: 'data', target: '/data', readOnly: true, noCopy: true },
  });
  await enrollTrust(options, authority, review.reviewId);
  const checked: unknown = await checkTrust(options, authority);
  assert.ok(checked && typeof checked === 'object' && 'approved' in checked && checked.approved);
  await assert.rejects(checkTrust({ tree, profile: 'other' }, authority), denied);
  const changed = structuredClone(authority);
  changed.providers.runtime.options = { socket: '/other.sock' };
  await assert.rejects(checkTrust(options, changed), denied);
  await overlay('persistent');
  await assert.rejects(checkTrust(options, authority), denied);
});
