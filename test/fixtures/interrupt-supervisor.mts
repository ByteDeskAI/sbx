import assert from 'node:assert/strict';
import { writeSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { launchContainers } from '../../src/run/containers.ts';
import { runtimeProviders } from '../../src/run/providers.ts';
import { superviseRun } from '../../src/run/supervisor.ts';

const [, , phase, tree, grantStore, store] = process.argv;
const socket = process.env['SBX_TEST_DOCKER_SOCKET'];
assert.ok(tree && grantStore && store && socket && (phase === 'lease' || phase === 'started'));
const engine = runtimeProviders.get('docker').open({ socket });
assert.ok('images' in engine && engine.type === 'docker');
const launcher = fileURLToPath(new URL('../../bin/sbx.js', import.meta.url));

// Terminate this child at a deterministic boundary while the run lock is held.
const runtime = { store, engine };
await superviseRun({ tree }, { launcher, grantStore }, runtime, async ({ plan, run }): Promise<void> => {
  if (phase === 'lease') await run.attachVolume('broker', 'data', '/data', false);
  else await launchContainers(plan, run, engine);
  writeSync(1, run.id);
  process.kill(process.pid, 'SIGKILL');
});
