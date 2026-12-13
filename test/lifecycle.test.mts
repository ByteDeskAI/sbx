import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, {type TestContext} from 'node:test';

interface Fixture {
  stage(file: string, value: object | string, mode?: string): void;
  check(expected?: RegExp, args?: string[], input?: string): void;
  push(expected?: RegExp): void;
}

// Keep generated blobs and the index outside the checkout. No ref or checkout is changed.
async function fixture(t: TestContext): Promise<Fixture> {
  const dir = await mkdtemp(join(tmpdir(), 'sbx-check-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const objects = join(dir, 'objects');
  await mkdir(objects);
  const original = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-path', 'objects'], {encoding: 'utf8'}).trim();
  const env = {...process.env, GIT_INDEX_FILE: join(dir, 'index'), GIT_OBJECT_DIRECTORY: objects,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: original};
  const git = (args: string[], input?: string | Buffer): string =>
    execFileSync('git', args, {env, input, encoding: 'utf8'}).trim();
  git(['read-tree', '--empty']);
  function stage(file: string, value: object | string, mode = '100644'): void {
    const input = typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value);
    const id = git(['hash-object', '-w', '--stdin'], input);
    git(['update-index', '--add', '--cacheinfo', mode, id, file]);
  }
  function check(expected?: RegExp, args: string[] = [], input = ''): void {
    const result = spawnSync(process.execPath, ['scripts/check-lifecycle.mts', ...args], {env, input, encoding: 'utf8'});
    assert.ifError(result.error);
    assert.equal(result.status, expected ? 1 : 0, result.stderr);
    if (expected) assert.match(result.stderr, expected);
    else assert.equal(result.stderr, '');
  }
  function push(expected?: RegExp): void {
    const id = git(['write-tree']);
    const row = 'refs/heads/test ' + id + ' refs/heads/test ' + '0'.repeat(id.length) + '\n';
    check(expected, ['--pre-push'], row.repeat(2));
  }
  return {stage, check, push};
}

void test('lifecycle refuses malformed metadata and version drift in staged blobs', async t => {
  const {stage, check} = await fixture(t);
  check();
  check(/Expected no arguments/, ['--bad']);
  check(/Unexpected Git pre-push/, ['--pre-push'], 'invalid');
  check(undefined, ['--pre-push'], 'deleted ' + '0'.repeat(40));
  check(/Cannot inspect/, ['--pre-push'], 'missing ' + 'f'.repeat(40));
  const file = 'package.json';
  stage(file, 'link', '120000');
  check(/linked or conflicted/);
  stage(file, '');
  check(/Cannot read/);
  stage(file, Buffer.from([255]));
  check(/UTF-8/);
  stage(file, '{');
  check(/Invalid JSON/);
  stage(file, []);
  check(/JSON object/);
  stage(file, {version: 'unreleased'});
  check(/Invalid or missing version/);
  const meta = {version: '1.2.3-alpha.1'};
  stage(file, meta, '100755');
  stage('package-lock.json', {lockfileVersion: 3});
  check(/Invalid root package/);
  stage('package-lock.json', {...meta, packages: {'': {version: '1.2.3'}}});
  check(/Version mismatch/);
  stage('package-lock.json', {...meta, packages: {'': meta}});
  stage('site/npm-shrinkwrap.json', {packages: {'': {}}});
  stage('site/plugin.site.json', {});
  check(/Invalid or missing version/);
  stage('site/plugin.site.json', meta);
  check();
});

void test('pre-push checks plugin identity and the actual vendor tree', async t => {
  const {stage, push} = await fixture(t);
  const manifest = {version: '1.2.3', name: 'sbx'};
  stage('.claude-plugin/plugin.json', manifest);
  stage('.codex-plugin/plugin.json', {...manifest, name: 'other'});
  push(/Inconsistent plugin identity/);
  stage('.codex-plugin/plugin.json', manifest);
  stage('vendor.json', {enabled: false});
  push();
  stage('vendor.json', {output: ['src']});
  push(/output list/);
  stage('vendor.json', {output: ['.claude-plugin', 'missing']});
  push(/Missing or linked/);
  stage('missing', 'target', '120000');
  push(/Missing or linked/);
  stage('missing', 'contents', '100755');
  push();
});

void test('adoption records enforce managed paths, owners and unique migrations', async t => {
  const {stage, check, push} = await fixture(t);
  const put = (name: string, data: object): void => stage('.forge/' + name + '.json', {schemaVersion: 1, ...data});
  const capabilities = {site: false, docs: false, ci: true, deploy: false, vendor: false, rulebook: true,
    hooks: true, spi: true, harnesses: ['claude']};
  const manifest = {plugin: 'sbx', version: null, forgeVersion: '1.0.0', templateRevision: 'a'.repeat(40), capabilities};
  put('manifest', {});
  check(/invalid adoption document/);
  put('manifest', {...manifest, capabilities: {...capabilities, harnesses: ['claude', 'claude']}});
  check(/Invalid .forge\/manifest/);
  put('manifest', manifest);
  check(/baseline.json/);
  put('baseline', {files: []});
  check(/Incomplete adoption/);
  const entry = {path: '.claude-plugin/plugin.json', sha256: 'b'.repeat(64), owner: 'shared'};
  for (const files of [[entry, entry],[{...entry, owner: 'other'}],[{...entry, path: 'src/app.ts'}],[{...entry, sha256: 'bad'}]]) {
    put('baseline', {files});
    check(/baseline.json entry/);
  }
  put('baseline', {files: [entry]});
  const policy = {unknown: 'preserve', owners: {'scripts/check-lifecycle.mts': 'forge'}, excluded: ['.github/workflows/ci.yml']};
  put('policy', {...policy, excluded: ['scripts/check-lifecycle.mts']});
  check(/Invalid .forge\/policy/);
  put('policy', policy);
  for (const applied of [['one','one'], ['Bad'], [0]]) {
    put('migrations', {applied});
    check(/Invalid .forge\/migrations/);
  }
  put('migrations', {applied: ['migration-1']});
  check();
  push();
});
