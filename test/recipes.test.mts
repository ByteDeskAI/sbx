import type { TestContext } from 'node:test';
import { DiscoveryError } from '../src/errors.ts';
import { field, json, listField, objectField } from './json.mts';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { compilePlan } from '../src/plan/compiler.ts';
import { checkRecipe, isOfficial, listRecipes, loadRecipes, matchRecipe, recipeProviders } from '../src/recipes/index.ts';

const launcher = fileURLToPath(new URL('../bin/sbx.ts', import.meta.url));
const run = promisify(execFile);
const recipe = (body: string) => 'apiVersion: recipe/v1alpha1\n' + body;

async function repo(t: TestContext, files: Record<string, string>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sbx-recipes-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, '.sbx/recipes'), { recursive: true });
  for (const [name, text] of Object.entries(files)) await writeFile(join(root, name), text);
  return root;
}

void test('built-in recipes load from schema-checked data and keep their earlier behavior', async () => {
  assert.deepEqual(recipeProviders.types(), ['builtin', 'repo']);
  const { recipes, sources } = await listRecipes();
  assert.deepEqual(sources, ['builtin']);
  assert.deepEqual(recipes.map(({ image }) => image).sort(), ['mariadb', 'mysql', 'postgres', 'redis']);
  const postgres = matchRecipe('docker.io/library/postgres:16@sha256:' + 'a'.repeat(64));
  assert.ok(postgres);
  assert.equal(postgres.seeder, 'postgres');
  assert.deepEqual(postgres.generated, [{ key: 'POSTGRES_PASSWORD', bytes: 24, encoding: 'hex' }]);
  assert.equal(matchRecipe('redis')?.image, 'redis');
  assert.equal(matchRecipe('example.com/postgres:16'), undefined);
  assert.equal(matchRecipe('postgresql'), undefined);
  assert.equal(matchRecipe(undefined), undefined);
  assert.equal(isOfficial('library/redis:7', 'redis'), true);
});

void test('the recipe schema refuses unknown fields, stored values and malformed entries', () => {
  const base = { apiVersion: 'recipe/v1alpha1', image: 'x', generated: [] };
  assert.equal(checkRecipe({ ...base, ports: [{ target: 5432, protocol: 'tcp' }], probe: { kind: 'tcp', port: 5432 },
    storage: [{ target: '/var/lib/x' }], connection: { url: 'x://127.0.0.1:${services.x.hostPort}' }, seeder: 'x' }, 'test').image, 'x');
  for (const bad of [
    { ...base, secret: 'no' }, { ...base, image: 'Example/x' }, { ...base, apiVersion: 'recipe/v2' },
    { ...base, generated: [{ key: 'K', bytes: 0, encoding: 'hex' }] }, { ...base, generated: [{ key: 'K', value: 'fixed' }] },
    { ...base, probe: { kind: 'tcp', port: 1, path: '/' } }, { ...base, ports: [{ target: 70000, protocol: 'tcp' }] },
    { ...base, tags: [] }, { image: 'x', generated: [] },
  ]) assert.throws(() => checkRecipe(bad, 'test'), { code: 'RECIPE_INVALID' }, JSON.stringify(bad));
});

void test('a repo recipe beats a built-in one, and a tagged recipe beats a general one', async (t) => {
  const root = await repo(t, {
    '.sbx/recipes/pg16.yaml': recipe('image: postgres\ntags: ["16"]\ngenerated:\n  - {key: POSTGRES_PASSWORD, bytes: 32, encoding: base64url}\n'),
    '.sbx/recipes/queue.json': JSON.stringify({ apiVersion: 'recipe/v1alpha1', image: 'rabbitmq',
      generated: [{ key: 'RABBITMQ_DEFAULT_PASS', bytes: 16, encoding: 'hex' }] }),
    '.sbx/recipes/notes.txt': 'not a recipe',
    'compose.yaml': 'services:\n  new:\n    image: postgres:16-alpine\n  old:\n    image: postgres:12\n  queue:\n    image: rabbitmq:4\n',
  });
  const set = await loadRecipes(root);
  assert.deepEqual(set.sources, ['repo', 'builtin']);
  assert.equal(set.match('postgres:16')?.source, 'repo');
  assert.equal(set.match('postgres:16.3')?.source, 'repo');
  assert.equal(set.match('postgres:160')?.source, 'builtin');
  assert.equal(set.match('postgres:12')?.source, 'builtin');
  assert.equal(set.match('postgres')?.source, 'builtin');
  assert.equal(set.match('redis:7')?.source, 'builtin');

  const plan = await compilePlan({ tree: root });
  const generated = Object.fromEntries(plan.workloads.map(({ id, environment }) =>
    [id, environment.filter(({ action }) => action === 'generate').map(({ key, value }) => {
      assert.ok(value?.kind === 'generated');
      return [key, value.bytes, value.encoding];
    })]));
  assert.deepEqual(generated, {
    new: [['POSTGRES_PASSWORD', 32, 'base64url']],
    old: [['POSTGRES_PASSWORD', 24, 'hex']],
    queue: [['RABBITMQ_DEFAULT_PASS', 16, 'hex']],
  });

  const { stdout } = await run(process.execPath, [launcher, 'recipes', '--tree', root]);
  const report = json(stdout);
  assert.deepEqual(field(report, 'matches'), [
    { workload: 'new', image: 'postgres:16-alpine', recipe: 'postgres', source: 'repo' },
    { workload: 'old', image: 'postgres:12', recipe: 'postgres', source: 'builtin' },
    { workload: 'queue', image: 'rabbitmq:4', recipe: 'rabbitmq', source: 'repo' },
  ]);
  assert.ok(listField(report, 'recipes').some(row => objectField(row)['file'] === '.sbx/recipes/pg16.yaml'));
});

void test('repo recipes are refused when they conflict, break the schema or leave the tree', async (t) => {
  const same = 'image: postgres\ngenerated: []\n';
  const conflict = await repo(t, { '.sbx/recipes/a.yaml': recipe(same), '.sbx/recipes/b.yaml': recipe(same) });
  await assert.rejects(loadRecipes(conflict), { code: 'RECIPE_CONFLICT' });

  const invalid = await repo(t, { '.sbx/recipes/a.yaml': recipe('image: postgres\ngenerated: []\npassword: hunter2\n') });
  await assert.rejects(loadRecipes(invalid),
    (error: unknown) => error instanceof DiscoveryError && error.code === 'RECIPE_INVALID' && error.location?.file === '.sbx/recipes/a.yaml' && !/hunter2/.test(error.message));

  const outside = await repo(t, {});
  const elsewhere = await repo(t, { 'r.yaml': recipe(same) });
  await symlink(join(elsewhere, 'r.yaml'), join(outside, '.sbx/recipes/link.yaml'));
  await assert.rejects(loadRecipes(outside), { code: 'PATH_OUTSIDE_TREE' });

  const none = await realpath(await mkdtemp(join(tmpdir(), 'sbx-recipes-')));
  t.after(() => rm(none, { recursive: true, force: true }));
  assert.deepEqual((await loadRecipes(none)).recipes.map(({ source }) => source), ['builtin', 'builtin', 'builtin', 'builtin']);
});

void test('sbx recipes lists built-in recipes and accepts only a tree', async () => {
  const { stdout } = await run(process.execPath, [launcher, 'recipes']);
  const result = json(stdout);
  assert.equal(field(result, 'version'), 1);
  assert.deepEqual(field(result, 'sources'), ['builtin']);
  assert.ok(listField(result, 'recipes').some(row => field(row, 'image') === 'postgres' && field(row, 'seeder') === 'postgres'));
  await assert.rejects(run(process.execPath, [launcher, 'recipes', '--profile', 'x']), { code: 2 });
});

void test('recipe reader replacement is scoped and validates contributed data', async () => {
  const selected = recipeProviders.snapshot([{
    type: 'repo',
    recipes: () => [{ apiVersion: 'recipe/v1alpha1', image: 'postgres', generated: [] }],
  }]);
  assert.equal((await loadRecipes(undefined, undefined, selected)).match('postgres:16')?.source, 'repo');
  assert.equal((await loadRecipes()).match('postgres:16')?.source, 'builtin');
  const malformed = { apiVersion: 'recipe/v1alpha1' as const, image: 'postgres', generated: [] };
  Reflect.deleteProperty(malformed, 'apiVersion');
  Reflect.deleteProperty(malformed, 'generated');
  const invalid = recipeProviders.snapshot([{ type: 'repo', recipes: () => [malformed] }]);
  await assert.rejects(loadRecipes(undefined, undefined, invalid), { code: 'RECIPE_INVALID' });
});

void test('recipe reports distinguish an empty project, unknown images, conflicts and invalid input', async t => {
  const { recipeReport } = await import('../src/recipes/report.ts');
  const tree = await repo(t, { '.sbx/recipes/minimal.yaml': recipe('image: queue\ngenerated: []\n') });
  const options = { tree, 'plugin-store': tree + '-missing-store' };
  assert.equal(isOfficial(undefined, 'redis'), false);
  assert.deepEqual((await recipeReport(options)).matches, []);
  const path = join(tree, 'compose.yaml');
  await writeFile(path, 'services:\n  web:\n    image: registry.invalid/custom:1\n  task:\n    image: queue:2\n');
  const report = await recipeReport(options);
  assert.ok(report.matches.some(row => row.workload === 'web' && row.recipe === null));
  assert.ok(report.matches.some(row => row.workload === 'task' && row.source === 'repo'));
  await writeFile(path, 'services: [');
  await assert.rejects(recipeReport({ tree }), DiscoveryError);
  const row = { apiVersion: 'recipe/v1alpha1' as const, image: 'queue', generated: [] };
  const conflict = recipeProviders.snapshot([{ type: 'repo', recipes: () => [row, row] }]);
  await assert.rejects(loadRecipes(undefined, undefined, conflict), { code: 'RECIPE_CONFLICT' });
});
