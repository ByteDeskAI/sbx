import assert from 'node:assert/strict';
import { writeSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { launchContainers } from '../../src/run/containers.js';
import { runtimeProviders } from '../../src/run/providers.js';
import { superviseRun } from '../../src/run/supervisor.js';

interface LeaseHandle {
  readonly id: string;
  attachVolume(workload: string, source: string, target: string, readOnly: boolean): Promise<string>;
}

interface Checkpoint {
  readonly plan: unknown;
  readonly run: LeaseHandle;
}

const [, , phase, tree, grantStore, store] = process.argv;
const socket = process.env['SBX_TEST_DOCKER_SOCKET'];
assert.ok(tree && grantStore && store && socket && (phase === 'lease' || phase === 'started'));
interface DockerOptions { readonly socket: string }
interface DockerProvider { open(options: DockerOptions): unknown }
function provider(value: unknown): value is DockerProvider {
  return typeof value === 'object' && value !== null && 'open' in value && typeof value.open === 'function';
}
const docker: unknown = runtimeProviders.get('docker');
assert.ok(provider(docker));
const engine = docker.open({ socket });
assert.ok(engine && typeof engine === 'object' && 'type' in engine && engine.type === 'docker');
const launcher = fileURLToPath(new URL('../../bin/sbx.js', import.meta.url));

// Terminate this child at a deterministic boundary while the run lock is held.
const runtime = { store, engine, processes: undefined, events: undefined, preflight: undefined };
await superviseRun({ tree }, { launcher, grantStore }, runtime, async ({ plan, run }: Checkpoint): Promise<void> => {
  if (phase === 'lease') await run.attachVolume('broker', 'data', '/data', false);
  else await launchContainers(plan, run, engine);
  writeSync(1, run.id);
  process.kill(process.pid, 'SIGKILL');
});
