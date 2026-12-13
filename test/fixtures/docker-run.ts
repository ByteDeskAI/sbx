import assert from 'node:assert/strict';
import type { DockerApi } from '../../src/run/docker-contracts.ts';
import { runtimeProviders } from '../../src/run/providers.js';
import { downRun, startDockerRun } from '../../src/run/supervisor.js';
import { enrollTrust, reviewTrust } from '../../src/trust/index.js';

type Engine = Pick<DockerApi, 'type' | 'exec' | 'close'>;
interface Factory { open(options: { socket?: string }): unknown }
interface Authority { launcher: string; grantStore: string }
interface Resource { id: string; token: string; kind: string; logical: string }
interface Journal { id: string; storeId: string; generation: string; resources: Resource[]; expiresAt: number | null }
interface Started { record: Journal; result: { publications: unknown[] } }
interface Fixture { tree: string; store: string; authority: Authority; engine: Engine }

function factory(value: unknown): value is Factory {
  return !!value && typeof value === 'object' && 'open' in value && typeof value.open === 'function';
}
function docker(value: unknown): value is Engine {
  return !!value && typeof value === 'object' && 'type' in value && value.type === 'docker' &&
    'close' in value && typeof value.close === 'function' && 'exec' in value && typeof value.exec === 'function';
}
export function openDocker(socket?: string): Engine {
  const provider: unknown = runtimeProviders.get('docker');
  assert.ok(factory(provider));
  const engine = provider.open(socket === undefined ? {} : { socket });
  assert.ok(docker(engine));
  return engine;
}
function resource(value: unknown): value is Resource {
  return !!value && typeof value === 'object' && 'id' in value && typeof value.id === 'string' &&
    'kind' in value && typeof value.kind === 'string' && 'token' in value && typeof value.token === 'string' &&
    'logical' in value && typeof value.logical === 'string';
}
function started(value: unknown): value is Started {
  if (!value || typeof value !== 'object' || !('record' in value) || !('result' in value)) return false;
  const { record, result } = value;
  return !!record && typeof record === 'object' && 'id' in record && typeof record.id === 'string' &&
    'storeId' in record && typeof record.storeId === 'string' && 'generation' in record && typeof record.generation === 'string' &&
    'expiresAt' in record && (record.expiresAt === null || typeof record.expiresAt === 'number') &&
    'resources' in record && Array.isArray(record.resources) && record.resources.every(resource) &&
    !!result && typeof result === 'object' && 'publications' in result && Array.isArray(result.publications);
}
export async function startFixture({ tree, store, authority, engine }: Fixture): Promise<Started> {
  const review: unknown = await reviewTrust({ tree }, authority);
  assert.ok(review && typeof review === 'object' && 'reviewId' in review && typeof review.reviewId === 'string');
  await enrollTrust({ tree }, authority, review.reviewId);
  const run: unknown = await startDockerRun({ tree }, authority, { store, engine });
  if (started(run)) return run;
  if (run && typeof run === 'object' && 'record' in run && run.record && typeof run.record === 'object' &&
      'id' in run.record && typeof run.record.id === 'string') {
    await downRun({ tree, store, engine, id: run.record.id });
  }
  assert.fail('Unexpected Docker run report');

}

interface Stop { tree: string; store: string; engine: Engine; id: string }
export async function stopFixture(options: Stop): Promise<void> {
  const report: unknown = await downRun(options);
  assert.ok(report && typeof report === 'object' && 'issues' in report);
  assert.deepEqual(report.issues, []);
}
