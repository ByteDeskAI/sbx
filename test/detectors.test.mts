import type { Merged } from '../src/detect/merge.ts';
import type { Fields, Tier, Kind } from '../src/detect/facts.ts';
import { present } from './json.mts';
type Row = [Kind, Tier, Fields, string];
import type { Report, Request } from '../src/detect/contracts.ts';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { isReport } from '../src/detect/facts.ts';
import { detect } from '../src/detect/index.ts';

// Builds a tree from `{ path: text }`.
async function treeOf(t: TestContext, files: Record<string, string>) {
  const tree = await realpath(await mkdtemp(join(tmpdir(), 'sbx-detectors-')));
  t.after(() => rm(tree, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(tree, path)), { recursive: true });
    await writeFile(join(tree, path), text);
  }
  return tree;
}

// What one detector found: `[kind, tier, fields, 'file:line']` for each fact it is evidence for.
const rows = (report: Report, detector: string) => report.facts.flatMap<Row>(({ kind, tier, evidence, overridden, review, conflicts, ...fields }) => {
  const own = evidence.filter((item) => item.detector === detector).map(({ file, line }) => `${file}:${line}`);
  return own.length ? [[kind, tier, fields, own.join(' ')]] : [];
});
const warned = (report: Report) => report.warnings.map(({ code, detector, file, line }) => [file, line, detector, code]);
const quotes = (report: Report) => report.facts.flatMap(({ evidence }) => evidence.map(({ quote }) => quote)).filter(quote => quote !== undefined);

// Every report here is valid, the same on a second run, and holds none of the planted values.
async function read(t: TestContext, files: Record<string, string>, options: Request = {}) {
  const tree = await treeOf(t, files);
  const report = await detect({ tree, ...options });
  assert.ok(isReport(report));
  assert.deepEqual(await detect({ tree, ...options }), report);
  assert.doesNotMatch(JSON.stringify(report), /invented/);
  assert.ok(report.facts.every(({ tier, review }) => (review === true) === ['inferred', 'suggested'].includes(tier)));
  return report;
}

void test('dockerfile: the final stage gives the runtime, ports, command, health path, key names and workdir', async (t) => {
  const report = await read(t, {
    Dockerfile: `# syntax=docker/dockerfile:1
ARG NODE_VERSION=20.11
ARG PORT=4310
FROM node:\${NODE_VERSION}-alpine AS base
WORKDIR /srv
ENV NODE_ENV=production API_TOKEN="invented-docker-value"
FROM golang:1.22 AS build
EXPOSE 9999
CMD ["invented-build-stage"]
FROM base
WORKDIR app
ENV LEGACY invented-legacy-value
EXPOSE \${PORT} 9229/tcp $UNSET
HEALTHCHECK --interval=5s CMD curl -f http://localhost:4310/healthz?token=invented-query || exit 1
ENTRYPOINT ["node"]
CMD ["server.js", "--mode", \\
     "two words"]
`,
    'Dockerfile.worker': 'FROM python:3.12-slim\nCMD python -m worker\n',
    'db/pg.dockerfile': 'FROM postgres:16\nEXPOSE 5432\n',
    'Dockerfile.dockerignore': 'node_modules\n',
    'bad/Dockerfile': 'RUN echo invented-no-from\n',
    'odd/Dockerfile': 'FROM scratch\nEXPOSE http\nCOPY <<EOF /x\nCMD invented-heredoc\nEOF\nHEALTHCHECK NONE\n',
  });
  assert.deepEqual(rows(report, 'dockerfile'), [
    ['workload', 'declared', { workload: 'db-pg', path: 'db' }, 'db/pg.dockerfile:1'],
    ['workload', 'declared', { workload: 'odd', path: 'odd' }, 'odd/Dockerfile:1'],
    ['workload', 'declared', { workload: 'web', path: '.', workdir: '/srv/app' }, 'Dockerfile:10'],
    ['workload', 'declared', { workload: 'worker', path: '.' }, 'Dockerfile.worker:1'],
    ['start-command', 'declared', { workload: 'web', command: 'node server.js --mode "two words"' }, 'Dockerfile:16'],
    ['start-command', 'declared', { workload: 'worker', command: 'python -m worker' }, 'Dockerfile.worker:2'],
    ['port', 'declared', { workload: 'db-pg', port: 5432 }, 'db/pg.dockerfile:2'],
    ['port', 'declared', { workload: 'web', port: 4310 }, 'Dockerfile:13'],
    ['port', 'declared', { workload: 'web', port: 9229 }, 'Dockerfile:13'],
    // An ARG default fills in the base image tag. The build stage's golang image is not the runtime.
    ['runtime-version', 'declared', { runtime: 'node', version: '20.11' }, 'Dockerfile:4'],
    ['runtime-version', 'declared', { runtime: 'python', version: '3.12' }, 'Dockerfile.worker:1'],
    ['service-need', 'declared', { service: 'postgres', version: '16' }, 'db/pg.dockerfile:1'],
    ['environment-key', 'declared', { key: 'API_TOKEN', workload: 'web' }, 'Dockerfile:6'],
    ['environment-key', 'declared', { key: 'LEGACY', workload: 'web' }, 'Dockerfile:12'],
    ['environment-key', 'declared', { key: 'NODE_ENV', workload: 'web' }, 'Dockerfile:6'],
    ['health-path', 'declared', { workload: 'web', path: '/healthz' }, 'Dockerfile:14'],
  ]);
  assert.deepEqual(warned(report), [
    ['bad/Dockerfile', 1, 'dockerfile', 'DETECT_INVALID_FILE'], ['odd/Dockerfile', 2, 'dockerfile', 'DETECT_INVALID_FILE'],
  ]);
  assert.deepEqual(quotes(report), ['EXPOSE 5432', 'EXPOSE 4310', 'EXPOSE 9229', 'FROM node:20.11-alpine', 'FROM python:3.12-slim',
    'FROM postgres:16']);
});

void test('kubernetes: plain manifests give workloads, images, ports, key names and probes, never values or Secret data', async (t) => {
  const report = await read(t, {
    'k8s/web.yaml': `apiVersion: apps/v1
kind: Deployment
metadata:
  name: lantern-web
spec:
  template:
    metadata:
      labels: { app: lantern, tier: web }
    spec:
      containers:
        - name: web
          image: ghcr.io/lantern/web:1.4.2
          command: [node]
          args: [server.js]
          ports:
            - containerPort: 4310
          env:
            - name: DATABASE_URL
              value: postgres://u:invented-k8s-value@db/x
            - name: API_KEY
              valueFrom: { secretKeyRef: { name: invented-secret-ref, key: k } }
          envFrom:
            - secretRef: { name: invented-env-from }
          readinessProbe:
            httpGet: { path: /ready?x=invented, port: 4310 }
          livenessProbe:
            httpGet: { path: /live, port: 4310 }
---
apiVersion: v1
kind: Service
metadata:
  name: lantern
spec:
  selector: { app: lantern }
  ports:
    - port: 80
      targetPort: 4310
    - port: 9090
    - port: 81
      targetPort: named
---
apiVersion: v1
kind: Secret
metadata:
  name: lantern-secret
stringData:
  password: invented-secret-data
`,
    'deploy/base/db.yml': 'apiVersion: apps/v1\nkind: StatefulSet\nmetadata: { name: db }\nspec:\n  template:\n    spec:\n      containers:\n' +
      '        - image: postgres:16\n          ports: [{ containerPort: 5432 }]\n',
    'deploy/values.yaml': 'replicas: 2\nimage: invented-values\n',
    'deploy/kustomization.yaml': 'apiVersion: kustomize.config.k8s.io/v1beta1\nkind: Kustomization\nresources: [invented-resource]\n',
    // A Helm template is skipped. A chart file with no template in it is plain YAML.
    'charts/lantern/templates/deployment.yaml': 'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: {{ .Release.Name }}-invented\n',
    'charts/lantern/templates/agent.yaml': 'apiVersion: apps/v1\nkind: DaemonSet\nmetadata:\n  name: agent\nspec: {}\n',
    'manifests/broken.yaml': 'apiVersion: v1\nkind: Service\nmetadata: {name: invented-broken\n',
    'manifests/odd.yaml': 'apiVersion: v1\nkind: Service\nmetadata: [1]\nspec: 7\n---\napiVersion: apps/v1\nkind: Deployment\n' +
      'metadata:\n  name: odd\nspec:\n  template: [1]\n',
    'src/app.yaml': 'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: invented-other-folder\n',
  });
  assert.deepEqual(rows(report, 'kubernetes'), [
    ['workload', 'declared', { workload: 'agent' }, 'charts/lantern/templates/agent.yaml:4'],
    ['workload', 'declared', { workload: 'db', image: 'postgres:16' }, 'deploy/base/db.yml:3'],
    ['workload', 'declared', { workload: 'lantern-web', image: 'ghcr.io/lantern/web:1.4.2' }, 'k8s/web.yaml:4'],
    ['workload', 'declared', { workload: 'odd' }, 'manifests/odd.yaml:9'],
    ['start-command', 'declared', { workload: 'lantern-web', command: 'node server.js' }, 'k8s/web.yaml:13'],
    ['port', 'declared', { workload: 'db', port: 5432 }, 'deploy/base/db.yml:9'],
    // The Service's selector picks the Deployment, so its target port is the same fact.
    ['port', 'declared', { workload: 'lantern-web', port: 4310 }, 'k8s/web.yaml:16 k8s/web.yaml:36'],
    ['port', 'declared', { workload: 'lantern-web', port: 9090 }, 'k8s/web.yaml:38'],
    ['service-need', 'declared', { service: 'postgres', version: '16', image: 'postgres:16' }, 'deploy/base/db.yml:8'],
    ['environment-key', 'declared', { key: 'API_KEY', workload: 'lantern-web' }, 'k8s/web.yaml:20'],
    ['environment-key', 'declared', { key: 'DATABASE_URL', workload: 'lantern-web' }, 'k8s/web.yaml:18'],
    ['health-path', 'declared', { workload: 'lantern-web', path: '/ready' }, 'k8s/web.yaml:25'],
  ]);
  assert.deepEqual(warned(report), [['manifests/broken.yaml', 4, 'kubernetes', 'INVALID_YAML']]);
  assert.deepEqual(report.decisions, []);
});

void test('runtime-versions: each version file names a runtime, with a version when it holds one', async (t) => {
  const report = await read(t, {
    '.nvmrc': 'v20.11.1\n', '.node-version': '20.11.1\n', '.python-version': '# pinned\n3.12.4\n3.11.9\n', '.ruby-version': 'ruby-3.3.1\n',
    '.go-version': '1.22.5\n', '.java-version': 'temurin-21.0.2+13\n',
    '.tool-versions': 'nodejs 20.11.1\npython 3.12.4 3.11.9 # two\nterraform 1.8.0\nbroken\ndeno 1.44.0\n',
    'mise.toml': '[tools]\nbun = "1.1.8"\nphp = ["8.3", "8.2"]\nelixir = { version = "1.16" }\n"npm:prettier" = "3"\n',
    'legacy/.mise.toml': '[tools.erlang]\nversion = "26"\n',
    'rust-toolchain.toml': '[toolchain]\nchannel = "1.78.0"\n', 'legacy/rust-toolchain': 'stable\n',
    // A toolchain line counts only without a go line, which the manifest detector reads.
    'svc/go.mod': 'module courier\n\ntoolchain go1.22.5\n', 'legacy/go.mod': 'module old\ngo 1.22.5\ntoolchain go1.23.0\n',
    'alias/.nvmrc': 'lts/iron\n',
    'bad/.nvmrc': '\n\n', 'bad/.python-version': 'two invented words\n', 'bad/mise.toml': '[tools\nnode = \n',
    'bad/rust-toolchain.toml': '[toolchain]\nprofile = "minimal"\n',
  });
  assert.deepEqual(rows(report, 'runtime-versions'), [
    ['runtime-version', 'configured', { runtime: 'bun', version: '1.1.8' }, 'mise.toml:2'],
    ['runtime-version', 'configured', { runtime: 'deno', version: '1.44.0' }, '.tool-versions:5'],
    ['runtime-version', 'configured', { runtime: 'elixir', version: '1.16' }, 'mise.toml:4'],
    ['runtime-version', 'configured', { runtime: 'erlang', version: '26' }, 'legacy/.mise.toml:2'],
    ['runtime-version', 'configured', { runtime: 'go', version: '1.22.5' }, '.go-version:1 svc/go.mod:3'],
    ['runtime-version', 'configured', { runtime: 'java', version: '21.0.2' }, '.java-version:1'],
    // An alias such as lts/iron names no version, so it agrees with any.
    ['runtime-version', 'configured', { runtime: 'node', version: '20.11.1' }, '.node-version:1 .nvmrc:1 .tool-versions:1 alias/.nvmrc:1'],
    ['runtime-version', 'configured', { runtime: 'php', version: '8.3' }, 'mise.toml:3'],
    ['runtime-version', 'configured', { runtime: 'python', version: '3.12.4' }, '.python-version:2 .tool-versions:2'],
    ['runtime-version', 'configured', { runtime: 'ruby', version: '3.3.1' }, '.ruby-version:1'],
    ['runtime-version', 'configured', { runtime: 'rust', version: '1.78.0' }, 'legacy/rust-toolchain:1 rust-toolchain.toml:2'],
  ]);
  assert.deepEqual(warned(report), [
    ['.tool-versions', 4, 'runtime-versions', 'DETECT_INVALID_FILE'], ['bad/.nvmrc', 1, 'runtime-versions', 'DETECT_INVALID_FILE'],
    ['bad/.python-version', 1, 'runtime-versions', 'DETECT_INVALID_FILE'], ['bad/mise.toml', 1, 'runtime-versions', 'DETECT_INVALID_FILE'],
    ['bad/rust-toolchain.toml', 1, 'runtime-versions', 'DETECT_INVALID_FILE'],
  ]);
  assert.deepEqual(report.decisions, []);
});

void test('a Dockerfile base image outranks .nvmrc, engines and CI, and those three settle among themselves', async (t) => {
  const files = {
    '.nvmrc': '20\n', 'package.json': JSON.stringify({ engines: { node: '>=18' } }, null, 2),
    '.github/workflows/ci.yml': 'jobs:\n  test:\n    steps:\n      - uses: actions/setup-node@v4\n        with:\n          node-version: 22\n',
  };
  // Declared beats configured. The lower facts stay, each marked as agreeing or not.
  const declared = await read(t, { ...files, Dockerfile: 'FROM node:21-alpine\n' });
  const node = declared.facts.find(({ kind }) => kind === 'runtime-version');
  assert.ok(node);
  assert.deepEqual([node.tier, node.version, node.evidence.map(({ detector }) => detector)], ['declared', '21', ['dockerfile']]);
  assert.deepEqual(node.overridden.map(({ tier, detector, version, agrees }) => [tier, detector, version, agrees]), [
    ['configured', 'github-actions-services', '22', false], ['configured', 'runtime-versions', '20', false],
    ['configured', 'package-manifests', undefined, true],
  ]);
  assert.deepEqual(declared.decisions, []);

  // Without it, .nvmrc and the CI step are both configured and disagree. A range in engines takes no side.
  const configured = await read(t, files);
  assert.deepEqual(configured.decisions.map(decision => {
    assert.ok('tier' in decision);
    const { kind, tier, fields, candidates } = decision;
    return [kind, tier, fields, candidates.map(({ version, evidence }) => [version, present(evidence[0]).detector])];
  }), [
    ['runtime-version', 'configured', ['version'], [['20', 'runtime-versions'], ['22', 'github-actions-services']]],
  ]);
  const agreeing = await read(t, { ...files, '.nvmrc': '22\n', 'package-lock.json': '{}' });
  assert.deepEqual(agreeing.decisions, []);
  assert.deepEqual(rows(agreeing, 'runtime-versions'), [['runtime-version', 'configured', { runtime: 'node', version: '22' }, '.nvmrc:1']]);
});

const monorepo = {
  'package.json': JSON.stringify({ private: true, workspaces: { packages: ['apps/*', 'packages/*', '!packages/legacy'] } }, null, 2),
  'pnpm-workspace.yaml': 'packages:\n  - apps/*\n  - "tools/**"\n  - "!**/fixtures/**"\n',
  'turbo.json': '{\n  // tasks\n  "tasks": { "dev": {} },\n}\n',
  'nx.json': '{}', 'lerna.json': JSON.stringify({ packages: ['libs/*'] }),
  'apps/shop/package.json': JSON.stringify({ scripts: { dev: 'next dev' } }),
  'apps/admin/package.json': '{}', 'apps/notes/readme.txt': 'no manifest here',
  'packages/ui/package.json': '{}', 'packages/legacy/package.json': '{}',
  'tools/cli/deep/package.json': '{}', 'tools/fixtures/sample/package.json': '{}', 'libs/core/package.json': '{}',
  'services/gateway/project.json': JSON.stringify({ projectType: 'application' }, null, 2),
  'services/shared/project.json': JSON.stringify({ projectType: 'library' }),
  'go.work': 'go 1.22\n\nuse ./svc/courier\nuse (\n\t./svc/ledger // main\n\t./svc/missing\n)\n',
  'svc/courier/go.mod': 'module courier\ngo 1.22\n', 'svc/ledger/go.mod': 'module ledger\ngo 1.22\n',
  'Cargo.toml': '[workspace]\nmembers = ["crates/*"]\nexclude = ["crates/old"]\n',
  'crates/quill/Cargo.toml': '[package]\nname = "quill"\n', 'crates/old/Cargo.toml': '[package]\nname = "old"\n',
};

void test('monorepo-tools: workspace members become app folders for the app decision and --app', async (t) => {
  const report = await read(t, monorepo);
  assert.deepEqual(rows(report, 'monorepo-tools'), [
    ['workload', 'configured', { workload: 'apps-admin', path: 'apps/admin' }, 'package.json:3 pnpm-workspace.yaml:1'],
    ['workload', 'configured', { workload: 'apps-shop', path: 'apps/shop' }, 'package.json:3 pnpm-workspace.yaml:1'],
    ['workload', 'configured', { workload: 'crates-quill', path: 'crates/quill' }, 'Cargo.toml:2'],
    ['workload', 'configured', { workload: 'libs-core', path: 'libs/core' }, 'lerna.json:1'],
    ['workload', 'configured', { workload: 'packages-ui', path: 'packages/ui' }, 'package.json:3'],
    ['workload', 'configured', { workload: 'services-gateway', path: 'services/gateway' }, 'services/gateway/project.json:2'],
    ['workload', 'configured', { workload: 'svc-courier', path: 'svc/courier' }, 'go.work:3'],
    ['workload', 'configured', { workload: 'svc-ledger', path: 'svc/ledger' }, 'go.work:5'],
    ['workload', 'configured', { workload: 'tools-cli-deep', path: 'tools/cli/deep' }, 'pnpm-workspace.yaml:1'],
    ['framework', 'configured', { framework: 'lerna' }, 'lerna.json:1'],
    ['framework', 'configured', { framework: 'nx' }, 'nx.json:1'],
    ['framework', 'configured', { framework: 'turborepo' }, 'turbo.json:1'],
  ]);
  assert.deepEqual(warned(report), []);
  // The members join the folders other detectors found, in one `app` decision.
  assert.deepEqual(report.decisions.map(({ kind, candidates }) => [kind, candidates.map(({ path }) => path)]), [['app', [
    'apps/admin', 'apps/shop', 'crates/quill', 'libs/core', 'packages/ui', 'services/gateway', 'svc/courier', 'svc/ledger', 'tools/cli/deep',
  ]]]);
  const shop = present(present(report.decisions[0]).candidates[1]);
  assert.deepEqual(shop.evidence.map(({ detector, file }) => `${detector} ${file}`), [
    'package-manifests apps/shop/package.json', 'monorepo-tools package.json', 'monorepo-tools pnpm-workspace.yaml']);

  const chosen = await read(t, monorepo, { app: 'apps/admin' });
  assert.deepEqual([chosen.app, chosen.decisions], ['apps/admin', []]);
  assert.deepEqual(rows(chosen, 'monorepo-tools').filter(([kind]) => kind === 'workload'), [
    ['workload', 'configured', { workload: 'web', path: 'apps/admin' }, 'package.json:3 pnpm-workspace.yaml:1'],
  ]);

  const broken = await read(t, {
    'pnpm-workspace.yaml': 'packages: [a\n', 'turbo.json': '[', 'lerna.json': '7', 'nx.json': '{', 'a/project.json': '{', 'go.work': 'use (\n',
    'package.json': '{"workspaces": 7}', 'Cargo.toml': '[workspace]\nmembers = 7\n',
  });
  assert.deepEqual(rows(broken, 'monorepo-tools'), []);
  assert.deepEqual(warned(broken), [
    ['a/project.json', 1, 'monorepo-tools', 'DETECT_INVALID_FILE'], ['lerna.json', 1, 'monorepo-tools', 'DETECT_INVALID_FILE'],
    ['nx.json', 1, 'monorepo-tools', 'DETECT_INVALID_FILE'], ['pnpm-workspace.yaml', 2, 'monorepo-tools', 'INVALID_YAML'],
    ['turbo.json', 1, 'monorepo-tools', 'DETECT_INVALID_FILE'],
  ]);
});

void test('framework-settings: config files name the framework, a stated port is configured and a default is inferred', async (t) => {
  const report = await read(t, {
    // Script configs are named to the detector and never opened or run.
    'next.config.mjs': 'throw new Error("invented-config-ran")\n',
    'admin/vite.config.ts': 'export default { server: { port: 9999 }, token: "invented-vite-value" }\n',
    'site/nuxt.config.ts': 'invented',
    'ng/angular.json': JSON.stringify({ projects: { shop: { architect: { serve: { options: { port: 4201 } } } } } }, null, 2),
    'dj/manage.py': '#!/usr/bin/env python\nimport os\n\ndef main():\n    os.environ.setdefault("DJANGO_SETTINGS_MODULE", "lantern.settings")\n',
    'tool/manage.py': 'print("not django")\n',
    'rb/config/application.rb': 'require "rails"\nmodule Lantern\n  class Application < Rails::Application\n  end\nend\n',
    'jv/src/main/resources/application.properties': '# c\nserver.port=8081\n' +
      'spring.datasource.url=jdbc:postgresql://db:5432/app?password=invented-jdbc-value\nspring.datasource.password=invented-spring-password\n' +
      'spring.data.redis.host: cache\nmanagement.endpoints.web.exposure.include=health\n',
    'jv2/src/main/resources/application.yml': 'server:\n  port: ${PORT:8085}\nspring:\n  datasource:\n' +
      '    url: jdbc:mysql://u:invented-yaml-value@db/app\n  kafka:\n    bootstrap-servers: k:9092\n---\nspring:\n  datasource:\n' +
      '    url: jdbc:h2:mem:test\n',
    'jv3/src/main/resources/application.yaml': 'spring: {application: {name: x}}\n',
    'cs/Program.cs': 'var builder = WebApplication.CreateBuilder(args);\nvar app = builder.Build();\napp.Run("http://localhost:5005");\n',
    'cs/Properties/launchSettings.json': '﻿{\n  "profiles": {\n    "http": {\n' +
      '      "applicationUrl": "https://localhost:7001;http://localhost:5001",\n' +
      '      "environmentVariables": { "ASPNETCORE_ENVIRONMENT": "invented-launch-value" }\n    }\n  }\n}\n',
    'console/Program.cs': 'Console.WriteLine("hi");\n',
    'bad/angular.json': '{ "projects": 7 }', 'bad/Properties/launchSettings.json': '[]',
    'bad/src/main/resources/application.yml': 'server: {port: 1\n',
  });
  const found = rows(report, 'framework-settings');
  assert.deepEqual(found.filter(([kind]) => kind === 'framework').map(([, tier, { framework }, source]) => [framework, tier, source]), [
    ['angular', 'configured', 'ng/angular.json:1'], ['aspnet', 'configured', 'cs/Program.cs:1 cs/Properties/launchSettings.json:1'],
    ['django', 'configured', 'dj/manage.py:5'], ['next', 'configured', 'next.config.mjs:1'], ['nuxt', 'configured', 'site/nuxt.config.ts:1'],
    ['rails', 'configured', 'rb/config/application.rb:3'],
    ['spring', 'configured', 'jv/src/main/resources/application.properties:1 jv2/src/main/resources/application.yml:1 ' +
      'jv3/src/main/resources/application.yaml:1'],
    ['vite', 'configured', 'admin/vite.config.ts:1'],
  ]);
  assert.deepEqual(found.filter(([kind]) => kind === 'port').map(([, tier, { workload, port }]) => [workload, port, tier]), [
    ['admin', 5173, 'inferred'], ['cs', 5001, 'configured'], ['cs', 5005, 'configured'], ['cs', 7001, 'configured'], ['dj', 8000, 'inferred'],
    ['jv', 8081, 'configured'], ['jv2', 8085, 'configured'], ['jv3', 8080, 'inferred'], ['ng', 4201, 'configured'], ['rb', 3000, 'inferred'],
    ['site', 3000, 'inferred'], ['web', 3000, 'inferred'],
  ]);
  assert.deepEqual(found.filter(([kind]) => kind === 'start-command').map(([, tier, { workload, command }]) => [workload, command, tier]), [
    ['admin', 'npx vite', 'inferred'], ['cs', 'dotnet run', 'inferred'], ['dj', 'python manage.py runserver', 'inferred'],
    ['ng', 'npx ng serve', 'inferred'], ['rb', 'bin/rails server', 'inferred'], ['site', 'npx nuxt dev', 'inferred'],
    ['web', 'npx next dev', 'inferred'],
  ]);
  // Spring: the kind of database only. An embedded H2 database needs no service.
  assert.deepEqual(found.filter(([kind]) => kind === 'service-need').map(([, tier, { service }, source]) => [service, tier, source]), [
    ['kafka', 'configured', 'jv2/src/main/resources/application.yml:7'], ['mysql', 'configured', 'jv2/src/main/resources/application.yml:5'],
    ['postgres', 'configured', 'jv/src/main/resources/application.properties:3'],
    ['redis', 'configured', 'jv/src/main/resources/application.properties:5'],
  ]);
  assert.deepEqual(found.filter(([kind]) => ['health-path', 'environment-key'].includes(kind)).map(([kind, tier, fields]) => [kind, tier, fields]), [
    ['environment-key', 'configured', { key: 'ASPNETCORE_ENVIRONMENT', workload: 'cs' }],
    ['environment-key', 'configured', { key: 'DJANGO_SETTINGS_MODULE', workload: 'dj' }],
    ['health-path', 'inferred', { workload: 'jv', path: '/actuator/health' }], ['health-path', 'inferred', { workload: 'rb', path: '/up' }],
  ]);
  assert.deepEqual(quotes(report), ['spring.kafka.bootstrap-servers', 'spring.datasource.url mysql', 'spring.datasource.url postgres',
    'spring.data.redis.host', 'DJANGO_SETTINGS_MODULE lantern.settings']);
  assert.deepEqual(warned(report), [
    ['bad/Properties/launchSettings.json', 1, 'framework-settings', 'DETECT_INVALID_FILE'],
    ['bad/angular.json', 1, 'framework-settings', 'DETECT_INVALID_FILE'],
    ['bad/src/main/resources/application.yml', 2, 'framework-settings', 'INVALID_YAML'],
  ]);

  // A script in package.json is configured, so it outranks the framework's default command.
  const scripted = await read(t, { 'next.config.js': 'invented', 'package.json': JSON.stringify({ scripts: { dev: 'next dev -p 4000' } }) });
  const start = scripted.facts.find(({ kind }) => kind === 'start-command');
  assert.ok(start);
  assert.deepEqual([start.command, start.tier, start.overridden.map(({ detector, command, agrees }) => [detector, command, agrees])],
    ['npm run dev', 'configured', [['framework-settings', 'npx next dev', false]]]);
});

void test('migrations: each tool gives a migration or seed job with its usual command, and the kind of database', async (t) => {
  const report = await read(t, {
    'package.json': JSON.stringify({ prisma: { seed: 'tsx prisma/seed.ts' } }, null, 2),
    'prisma/schema.prisma': 'generator client {\n  provider = "prisma-client-js"\n}\n\ndatasource db {\n  provider = "postgresql"\n' +
      '  url      = "postgres://u:invented-prisma-value@h/db"\n}\n',
    'prisma/migrations/0001_init/migration.sql': 'invented', 'prisma/migrations/0002_more/migration.sql': 'invented',
    'prisma/seed.ts': 'invented',
    'knex/knexfile.js': 'invented', 'knex/seeds/01_users.js': 'invented',
    'seq/.sequelizerc': 'invented', 'seq/seeders/01-demo.js': 'invented', 'lonely/seeders/01-demo.js': 'invented',
    'orm/ormconfig.json': '{\n  "type": "mysql",\n  "password": "invented-orm-value"\n}\n', 'orm2/src/data-source.ts': 'invented',
    'drz/drizzle.config.ts': 'export default { dialect: "postgresql", dbCredentials: { url: "postgres://u:invented-drizzle-value@h/d" } }\n',
    'py/alembic.ini': '[alembic]\nscript_location = alembic\nsqlalchemy.url = postgresql+psycopg2://u:invented-alembic-value@h/db\n',
    'dj/manage.py': 'invented', 'dj/shop/orders/migrations/0001_initial.py': 'invented', 'dj/shop/orders/migrations/__init__.py': '',
    'nodj/app/migrations/0001_initial.py': 'invented',
    'rb/db/migrate/20240101000000_create_lanterns.rb': 'invented', 'rb/db/seeds.rb': 'invented',
    'rb/config/database.yml': 'default: &default\n  adapter: postgresql\n  password: <%= ENV["invented-erb-value"] %>\n',
    'fly/flyway.conf': 'flyway.url=jdbc:mariadb://h/db\nflyway.password=invented-flyway-value\n',
    'fly2/src/main/resources/db/migration/V1__init.sql': 'invented',
    'liq/liquibase.properties': 'changeLogFile=x.xml\nurl: jdbc:sqlserver://h;password=invented-liquibase-value\n',
    'gom/db/migrations/000001_init.up.sql': 'invented', 'gom/db/migrations/000001_init.down.sql': 'invented',
    'raw/migrations/001_init.sql': 'invented', 'raw/seeds/001_demo.sql': 'invented',
    'lite/prisma/schema.prisma': 'datasource db {\n  provider = "sqlite"\n}\n',
    'bad/prisma/schema.prisma': 'datasource db {\n  url = env("X")\n', 'bad/ormconfig.json': '{',
  });
  const found = rows(report, 'migrations');
  assert.deepEqual(found.filter(([kind]) => kind.endsWith('-job')).map(([kind, , { job, command }, source]) => [kind, job, command, source]), [
    ['migration-job', 'bad-migrate', 'npx typeorm migration:run', 'bad/ormconfig.json:1'],
    ['migration-job', 'dj-migrate', 'python manage.py migrate', 'dj/shop/orders/migrations/0001_initial.py:1'],
    ['migration-job', 'drz-migrate', 'npx drizzle-kit migrate', 'drz/drizzle.config.ts:1'],
    ['migration-job', 'fly-migrate', 'flyway migrate', 'fly/flyway.conf:1'],
    ['migration-job', 'fly2-migrate', 'flyway migrate', 'fly2/src/main/resources/db/migration/V1__init.sql:1'],
    ['migration-job', 'gom-migrate', 'migrate -path db/migrations -database $DATABASE_URL up', 'gom/db/migrations/000001_init.up.sql:1'],
    ['migration-job', 'knex-migrate', 'npx knex migrate:latest', 'knex/knexfile.js:1'],
    ['migration-job', 'liq-migrate', 'liquibase update', 'liq/liquibase.properties:1'],
    // One job for the folder, with the first migration as its evidence.
    ['migration-job', 'migrate', 'npx prisma migrate deploy', 'prisma/migrations/0001_init/migration.sql:1'],
    ['migration-job', 'orm-migrate', 'npx typeorm migration:run', 'orm/ormconfig.json:1'],
    ['migration-job', 'orm2-migrate', 'npx typeorm migration:run', 'orm2/src/data-source.ts:1'],
    ['migration-job', 'py-migrate', 'alembic upgrade head', 'py/alembic.ini:1'],
    // Plain SQL files have no usual command.
    ['migration-job', 'raw-migrate', undefined, 'raw/migrations/001_init.sql:1'],
    ['migration-job', 'rb-migrate', 'bin/rails db:migrate', 'rb/db/migrate/20240101000000_create_lanterns.rb:1'],
    ['migration-job', 'seq-migrate', 'npx sequelize-cli db:migrate', 'seq/.sequelizerc:1'],
    ['seed-job', 'knex-seed', 'npx knex seed:run', 'knex/seeds/01_users.js:1'],
    ['seed-job', 'raw-seed', undefined, 'raw/seeds/001_demo.sql:1'],
    ['seed-job', 'rb-seed', 'bin/rails db:seed', 'rb/db/seeds.rb:1'],
    ['seed-job', 'seed', 'npx prisma db seed', 'package.json:3 prisma/seed.ts:1'],
    ['seed-job', 'seq-seed', 'npx sequelize-cli db:seed:all', 'seq/seeders/01-demo.js:1'],
  ]);
  assert.ok(found.every(([, tier]) => tier === 'configured'));
  assert.deepEqual(found.filter(([kind]) => kind === 'service-need').map(([, , { service }, source]) => [service, source]), [
    ['mariadb', 'fly/flyway.conf:1'], ['mssql', 'liq/liquibase.properties:2'], ['mysql', 'orm/ormconfig.json:2'],
    ['postgres', 'drz/drizzle.config.ts:1 prisma/schema.prisma:6 py/alembic.ini:3 rb/config/database.yml:2'],
  ]);
  // The kind of database is quoted. The rest of a connection URL never is.
  assert.deepEqual(quotes(report), ['flyway.url mariadb', 'url mssql', '"type": "mysql"', 'dialect: "postgresql"', 'provider = "postgresql"',
    'sqlalchemy.url postgres', 'adapter: postgresql']);
  assert.deepEqual(warned(report), [
    ['bad/ormconfig.json', 1, 'migrations', 'DETECT_INVALID_FILE'], ['bad/prisma/schema.prisma', 1, 'migrations', 'DETECT_INVALID_FILE'],
  ]);
});

void test('task-runners: task names are suggested commands and a setting outranks them', async (t) => {
  const report = await read(t, {
    Makefile: '.PHONY: dev test\nCC := gcc\nOUT = bin\ndev: deps\n\tAPI_TOKEN=invented-make-value ./run\ntest:\n\tgo test ./...\n' +
      'db-migrate:\n\t./migrate\nsetup:\n\t./setup\n%.o: %.c\n',
    'api/justfile': 'set shell := ["bash", "-c"]\nalias t := test\n\n# run it\n@serve port="8080":\n  ./serve {{port}}\ntest *args:\n' +
      '  cargo test\nbootstrap:\n  ./invented\n',
    'svc/Taskfile.yml': 'version: "3"\ntasks:\n  start:\n    cmds: [./start invented-task-value]\n  compile:\n    cmds: [go build]\n' +
      '  seed:\n    cmds: [./seed]\n',
    'js/package.json': JSON.stringify({ packageManager: 'pnpm@9.1.0', scripts: {
      serve: 'TOKEN=invented-script-value vite preview', 'db:migrate': 'knex migrate:latest', setup: 'invented', postinstall: 'invented',
      install: 'invented', lint: 'invented', test: 'vitest',
    } }, null, 2),
    'php/composer.json': JSON.stringify({ scripts: { test: 'phpunit', 'post-install-cmd': 'invented', serve: 'php -S 0.0.0.0:8000' } }, null, 2),
    'py/tox.ini': '[tox]\nenvlist = py312\n\n[testenv]\ncommands = pytest\n',
    'py2/noxfile.py': 'import nox\n\n@nox.session\ndef tests(session):\n    session.run("pytest")\n\ndef helper():\n    pass\n',
    'rb/Rakefile': 'require "rake"\n\ntask default: :test\ntask :test do\n  sh "rspec"\nend\ntask "db:migrate" => :environment\n',
    'bad/Taskfile.yml': 'tasks: [1]\n', 'bad2/Taskfile.yml': 'tasks: {a\n', 'bad/composer.json': '{', 'bad/Makefile': '\u0000\u0001\n:::\n',
  });
  assert.deepEqual(rows(report, 'task-runners'), [
    ['start-command', 'suggested', { workload: 'js', command: 'pnpm run serve' }, 'js/package.json:4'],
    ['start-command', 'suggested', { workload: 'php', command: 'composer run-script serve' }, 'php/composer.json:5'],
    ['start-command', 'suggested', { workload: 'svc', command: 'task start' }, 'svc/Taskfile.yml:3'],
    ['start-command', 'suggested', { workload: 'web', command: 'make dev' }, 'Makefile:4'],
    ['test-command', 'suggested', { workload: 'api', command: 'just test' }, 'api/justfile:7'],
    ['test-command', 'suggested', { workload: 'php', command: 'composer run-script test' }, 'php/composer.json:3'],
    ['test-command', 'suggested', { workload: 'py', command: 'tox' }, 'py/tox.ini:1'],
    ['test-command', 'suggested', { workload: 'py2', command: 'nox -s tests' }, 'py2/noxfile.py:4'],
    ['test-command', 'suggested', { workload: 'rb', command: 'rake test' }, 'rb/Rakefile:4'],
    ['test-command', 'suggested', { workload: 'web', command: 'make test' }, 'Makefile:6'],
    ['build-command', 'suggested', { workload: 'svc', command: 'task compile' }, 'svc/Taskfile.yml:5'],
    ['setup-command', 'suggested', { workload: 'api', name: 'bootstrap', command: 'just bootstrap' }, 'api/justfile:9'],
    ['setup-command', 'suggested', { workload: 'js', name: 'setup', command: 'pnpm run setup' }, 'js/package.json:6'],
    ['setup-command', 'suggested', { workload: 'web', name: 'setup', command: 'make setup' }, 'Makefile:10'],
    ['migration-job', 'suggested', { job: 'js-migrate', command: 'pnpm run db:migrate' }, 'js/package.json:5'],
    ['migration-job', 'suggested', { job: 'migrate', command: 'make db-migrate' }, 'Makefile:8'],
    ['migration-job', 'suggested', { job: 'rb-migrate', command: 'rake db:migrate' }, 'rb/Rakefile:7'],
    ['seed-job', 'suggested', { job: 'svc-seed', command: 'task seed' }, 'svc/Taskfile.yml:7'],
  ]);
  // The script named test in package.json is the manifest detector's, at its own tier.
  assert.deepEqual(report.facts.filter(({ kind, workload }) => kind === 'test-command' && workload === 'js')
    .map(({ tier, command, evidence }) => [tier, command, present(evidence[0]).detector]), [['configured', 'pnpm run test', 'package-manifests']]);
  assert.deepEqual(warned(report), [
    ['bad/Taskfile.yml', 1, 'task-runners', 'DETECT_INVALID_FILE'], ['bad/composer.json', 1, 'task-runners', 'DETECT_INVALID_FILE'],
    ['bad2/Taskfile.yml', 2, 'task-runners', 'INVALID_YAML'],
  ]);
  // A quote is the task name only, never the lines under it.
  assert.ok(quotes(report).every((quote) => /^[\w:"-]+$/.test(quote) || quote.startsWith('"packageManager"') || quote.startsWith('"test"')));

  const ranked = await read(t, {
    Makefile: 'dev:\n\t./run\nmigrate:\n\t./migrate\n', Procfile: 'web: bin/serve\n',
    'prisma/migrations/0001/migration.sql': 'invented',
  });
  const view = ({ tier, command, overridden }: Merged) => [tier, command, overridden.map(({ tier: lower, command: other }) => [lower, other])];
  assert.deepEqual(view(present(ranked.facts.find(({ kind }) => kind === 'start-command'))), ['declared', 'bin/serve', [['suggested', 'make dev']]]);
  assert.deepEqual(view(present(ranked.facts.find(({ kind }) => kind === 'migration-job'))),
    ['configured', 'npx prisma migrate deploy', [['suggested', 'make migrate']]]);
  assert.deepEqual(ranked.decisions, []);
});

void test('one detector is given a bounded number of files, and the rest is a reached limit', async (t) => {
  const manifests = Object.fromEntries(Array.from({ length: 12 }, (_unused, index) =>
    [`k8s/app-${String(index).padStart(2, '0')}.yaml`, `apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: app-${index}\n`]));
  const report = await read(t, { ...manifests, Procfile: 'web: bin/serve\n' }, { limits: { maxDetectorFiles: 5 } });
  assert.deepEqual(rows(report, 'kubernetes').map(([, , { workload }]) => workload), ['app-0', 'app-1', 'app-2', 'app-3', 'app-4']);
  assert.deepEqual(report.limits.hit.map(({ code, limit }) => [code, limit]), [['DETECT_LIMIT', 'maxDetectorFiles']]);
  assert.deepEqual(report.skipped, { 'detector-limit': 7 });
  assert.deepEqual(warned(report), [[undefined, undefined, 'kubernetes', 'DETECT_LIMIT']]);
  // The other detectors still get their files.
  assert.deepEqual(rows(report, 'procfile').length, 3);
  assert.deepEqual((await read(t, manifests)).limits.hit, []);
});
