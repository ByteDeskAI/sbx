import { readFileSync } from 'node:fs';
import { checkRunners } from '../src/checks/index.ts';
import { imageSources } from '../src/images/index.ts';
import { recipeProviders } from '../src/recipes/index.js';
import { evidenceSources } from '../src/run/ownership.js';
import { runtimeProviders } from '../src/run/providers.js';
import { secretSources } from '../src/secrets/index.js';
import { seeders } from '../src/seed/index.js';
import { stores } from '../src/store/index.js';
import { checkConformance, commandCases, httpCases } from './conformance/checks.js';
import { evidenceConformance } from './conformance/evidence.js';
import { FakeEngine } from './conformance/fakes.ts';
import { imageConformance } from './conformance/images.js';
import { recipeConformance } from './conformance/recipes.js';
import { runtimeConformance } from './conformance/runtime.ts';
import { secretConformance } from './conformance/secrets.js';
import { postgresDialect, seederConformance } from './conformance/seeder.js';
import { sourceConformance } from './conformance/source.js';
import { storeConformance } from './conformance/store.js';

// Runtime port.
const fake = new FakeEngine();
runtimeConformance('fake engine', { open: () => fake });

// Needs a local Docker engine that holds busybox:1.37. SBX_TEST_DOCKER_SOCKET selects its socket.
runtimeConformance('docker', {
  skip: process.env.SBX_TEST_DOCKER !== '1' && 'set SBX_TEST_DOCKER=1 to use a local Docker engine',
  open: () => runtimeProviders.get('docker').open({ socket: process.env.SBX_TEST_DOCKER_SOCKET }),
  image: 'busybox:1.37',
  listener: { command: ['httpd', '-f', '-p', '8093'], port: 8093 },
  engineOptions: { memory: '64m', pidsLimit: 64, tmpfs: { '/scratch-tmp': { size: '1m' } }, stopSignal: 'SIGTERM' },
  unsafeOptions: [
    { privileged: true }, { networkMode: 'host' }, { pid: 'host' }, { ipc: 'host' }, { capAdd: ['SYS_ADMIN'] },
    { binds: ['/:/host'] }, { devices: ['/dev/kmsg'] }, { ports: ['0.0.0.0:8093:8093'] }, { labels: { 'io.sandbox.run': 'x' } },
  ],
  timeout: 180_000,
});

// Needs a local Podman service, 6.2 or newer, that holds busybox:1.37. Run it on Linux, beside the service.
runtimeConformance('podman', {
  skip: process.env.SBX_TEST_PODMAN !== '1' && 'set SBX_TEST_PODMAN=1 and SBX_TEST_PODMAN_SOCKET to use a local Podman service',
  open: () => runtimeProviders.get('podman').open({ socket: process.env.SBX_TEST_PODMAN_SOCKET }),
  image: 'busybox:1.37',
  listener: { command: ['httpd', '-f', '-p', '8093'], port: 8093 },
  engineOptions: { memory: '64m', pidsLimit: 64, tmpfs: { '/scratch-tmp': { size: '1m' } }, stopSignal: 'SIGTERM' },
  unsafeOptions: [
    { privileged: true }, { networkMode: 'host' }, { pid: 'host' }, { ipc: 'host' }, { userns: 'keep-id' }, { capAdd: ['SYS_ADMIN'] },
    { binds: ['/:/host'] }, { devices: ['/dev/kmsg'] }, { ports: ['0.0.0.0:8093:8093'] }, { labels: { 'io.sandbox.run': 'x' } },
    { platform: 'linux/amd64' },
  ],
  timeout: 180_000,
});

// Needs a local cluster that holds busybox:1.37 on its nodes, such as one made by kind. SBX_TEST_KUBECTL is the
// absolute path of kubectl, SBX_TEST_KUBE_CONTEXT the context, and SBX_TEST_KUBECONFIG an optional kubeconfig.
runtimeConformance('kubernetes', {
  skip: process.env.SBX_TEST_KUBERNETES !== '1' && 'set SBX_TEST_KUBERNETES=1 to use a local Kubernetes cluster',
  open: () => runtimeProviders.get('kubernetes').open({
    kubectl: process.env.SBX_TEST_KUBECTL, context: process.env.SBX_TEST_KUBE_CONTEXT,
    ...(process.env.SBX_TEST_KUBECONFIG && { kubeconfig: process.env.SBX_TEST_KUBECONFIG }),
  }),
  image: 'busybox:1.37',
  engineOptions: { resources: { cpu: '100m', memory: '64Mi', limits: { memory: '96Mi' } } },
  unsafeOptions: [
    { privileged: true }, { hostNetwork: true }, { hostPID: true }, { hostIPC: true }, { hostPath: '/' },
    { hostPort: 8093 }, { capabilities: { add: ['SYS_ADMIN'] } }, { securityContext: { privileged: true } },
    { serviceAccountName: 'default' }, { nodeSelector: { 'kubernetes.io/hostname': 'x' } }, { runtimeClassName: 'x' },
    { labels: { 'io.sandbox.run': 'x' } }, { resources: { limits: { 'nvidia.com/gpu': '1' } } },
  ],
  timeout: 600_000,
});

runtimeConformance('native', { workloads: 'native', open: () => runtimeProviders.get('native').open() });

// Source reader port.
const sources = new URL('../src/sources/index.ts', import.meta.url).href;
const observatory = readFileSync(new URL('./fixtures/observatory/compose.yaml', import.meta.url), 'utf8');
const lamp = 'services:\n  lamp:\n    image: example.invalid/lamp\n';

sourceConformance('compose', {
  module: sources,
  load: (module) => module.sourceReaders.get('compose'),
  valid: [
    { name: 'a detected file', files: { 'compose.yaml': observatory }, request: {},
      check: ({ workloads, storage }) => {
        if (workloads.length !== 3 || storage.length !== 1) throw new Error('The fixture has three services and one volume.');
      } },
    { name: 'a declared file with an env_file', request: { path: 'stack/services.yaml' }, tripwires: ['stack/private.settings'],
      files: { 'stack/services.yaml': `services:
  sniffer:
    image: example.invalid/sensor
    env_file:
      - path: private.settings
        required: false
    environment: [INVENTED_TOKEN, 'SAMPLE=$INVENTED_TOKEN']
` } },
  ],
  malformed: [
    { name: 'a duplicate key', files: { 'compose.yaml': 'services: {}\nservices: {}\n' }, request: {}, code: 'INVALID_YAML' },
    { name: 'a recursive alias', request: {}, code: 'YAML_LIMIT',
      files: { 'compose.yaml': 'x-loop: &loop { <<: *loop }\nservices: {}\n' } },
    { name: 'a remote include', request: {}, code: 'UNSUPPORTED_COMPOSE',
      files: { 'compose.yaml': 'include: [https://example.invalid/base.yaml]\nservices: {}\n' } },
    { name: 'an unknown field', files: { 'compose.yaml': lamp + '    privileged: true\n' }, request: {}, code: 'UNSUPPORTED_COMPOSE' },
    { name: 'an oversized file', files: { 'compose.yaml': lamp + '#'.repeat(512 * 1024) }, request: {}, code: 'FILE_LIMIT' },
    { name: 'two candidate files', files: { 'compose.yaml': lamp, 'docker-compose.yml': lamp }, request: {}, code: 'COMPOSE_AMBIGUOUS' },
    { name: 'no file', files: {}, request: {}, code: 'COMPOSE_NOT_FOUND' },
    { name: 'a dotenv file', files: { '.env.yaml': lamp }, request: { path: '.env.yaml' }, code: 'UNSUPPORTED_COMPOSE' },
  ],
  escapes: [
    { name: 'a parent path', files: {}, outside: { 'outside.yaml': lamp }, request: { path: '../outside.yaml' } },
    { name: 'a symlinked file', files: {}, outside: { 'outside.yaml': lamp }, links: { 'escape.yaml': 'outside.yaml' },
      request: { path: 'escape.yaml' } },
    { name: 'a symlinked build context', outside: { 'elsewhere/Dockerfile': 'FROM scratch\n' }, links: { external: 'elsewhere' },
      files: { 'compose.yaml': 'services: { app: { build: ./external } }\n' }, request: {} },
  ],
});

sourceConformance('overlay', {
  module: sources,
  load: (module) => module.sourceReaders.get('overlay'),
  valid: [{ name: 'a self-contained overlay', request: { kind: 'overlay', configFile: 'sandbox.yaml' },
    files: { 'sandbox.yaml': 'apiVersion: sandbox/v1alpha1\nsource: {kind: overlay}\n' } }],
});

// Recipe port.
const recipe = (body) => 'apiVersion: recipe/v1alpha1\n' + body;
const plain = recipe('image: postgres\ngenerated: []\n');
const many = (count) => Object.fromEntries(Array.from({ length: count }, (_, i) =>
  [`.sbx/recipes/r${String(i).padStart(2, '0')}.yaml`, recipe(`image: image${i}\ngenerated: []\n`)]));

recipeConformance('builtin', { provider: recipeProviders.get('builtin') });

recipeConformance('repo', {
  provider: recipeProviders.get('repo'),
  trees: [
    { name: 'no recipe directory', files: {}, count: 0 },
    { name: 'the most files a repo may hold', files: many(64), count: 64 },
    { name: 'a repo that shadows and adds', count: 4, files: {
      '.sbx/recipes/pg.yaml': plain,
      '.sbx/recipes/pg16.yaml': recipe('image: postgres\ntags: ["16"]\ngenerated:\n' +
        '  - {key: POSTGRES_PASSWORD, bytes: 32, encoding: base64url}\n'),
      '.sbx/recipes/a-queue.json': JSON.stringify({ apiVersion: 'recipe/v1alpha1', image: 'rabbitmq',
        generated: [{ key: 'RABBITMQ_DEFAULT_PASS', bytes: 16, encoding: 'hex' }], ports: [{ target: 5672, protocol: 'tcp' }] }),
      '.sbx/recipes/Zed.yml': recipe('image: zed\ngenerated: []\n'),
      '.sbx/recipes/notes.txt': 'not a recipe',
    } },
  ],
  refused: [
    { name: 'two recipes for one image', code: 'RECIPE_CONFLICT', files: { '.sbx/recipes/a.yaml': plain, '.sbx/recipes/b.yaml': plain } },
    { name: 'the same tags in another order', code: 'RECIPE_CONFLICT', files: {
      '.sbx/recipes/a.yaml': recipe('image: postgres\ntags: ["16", "17"]\ngenerated: []\n'),
      '.sbx/recipes/b.yaml': recipe('image: postgres\ntags: ["17", "16"]\ngenerated: []\n') } },
    { name: 'a stored value', code: 'RECIPE_INVALID', absent: ['hunter2'],
      files: { '.sbx/recipes/a.yaml': plain + 'password: hunter2\n' } },
    { name: 'a duplicate key', code: 'INVALID_YAML', files: { '.sbx/recipes/a.yaml': plain + 'image: redis\n' } },
    { name: 'too many files', code: 'RECIPE_LIMIT', files: many(65) },
    { name: 'an oversized file', code: 'FILE_LIMIT', files: { '.sbx/recipes/a.yaml': plain + '#'.repeat(64 * 1024) } },
    { name: 'a symlinked file', code: 'PATH_OUTSIDE_TREE', outside: { 'r.yaml': plain }, links: { '.sbx/recipes/link.yaml': 'r.yaml' } },
    { name: 'a symlinked directory', code: 'PATH_OUTSIDE_TREE', outside: { 'r.yaml': plain }, links: { '.sbx/recipes': '.' } },
  ],
});

// Seeder port.
seederConformance('postgres', { seeder: seeders.get('postgres'), dialect: postgresDialect });

// Evidence port. Only the source for this platform can run.
for (const type of evidenceSources.types()) evidenceConformance(type, { source: evidenceSources.get(type) });

// Image port.
for (const type of imageSources.types()) imageConformance(type, { source: imageSources.get(type) });

// Secret port.
for (const type of secretSources.types()) secretConformance(type, { source: secretSources.get(type) });

// Check port. Each runner brings the cases for its own kind of check.
checkConformance('http', { runner: checkRunners.get('http'), cases: httpCases });
checkConformance('command', { runner: checkRunners.get('command'), cases: commandCases });

// Store port.
for (const type of stores.types()) storeConformance(type, { provider: stores.get(type) });
