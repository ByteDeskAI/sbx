import type { Context } from './harness.ts';
type Files = Readonly<Record<string, string>>;
interface Tree { name: string; files?: Files; outside?: Files; links?: Files }
interface Recipe { image: string; tags?: string[]; file?: string; pack?: string }
interface Merged extends Recipe { source: string }
interface RecipeSet { sources: string[]; recipes: Merged[]; match(image: string): Merged | undefined }
interface Options {
  provider: { type: string; recipes(root: string): object[] | Promise<object[]> };
  trees?: (Tree & { count?: number })[];
  refused?: (Tree & { code: string; absent?: string[] })[];
  load?(root: string): Promise<RecipeSet>;
  skip?: boolean | string;
}
async function defaultLoad(root: string): Promise<RecipeSet> { return loadRecipes(root, undefined); }
import type { Harness, Suite } from './harness.ts';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DiscoveryError } from '../errors.ts';
import { checkRecipe, loadRecipes } from '../recipes/index.ts';
import { declare } from './harness.ts';

/** The most recipes one provider may return, and the most bytes one recipe may hold as JSON. */
export const maxRecipes = 64;
export const maxRecipeBytes = 64 * 1024;

const keyOf = ({ image, tags }: Recipe) => JSON.stringify([image, [...(tags ?? [])].sort()]);
// Where a recipe came from is the core's note, not part of the recipe.
const data = <T extends Recipe>({ file: _file, pack: _pack, ...recipe }: T) => recipe;
function validate(list: object[], type: string): asserts list is Recipe[] {
  for (const recipe of list) {
    assert.ok('image' in recipe && typeof recipe.image === 'string');
    const { file: _file, pack: _pack, ...body } = Object.assign({ file: undefined, pack: undefined }, recipe);
    checkRecipe(body, type, undefined);
  }
}

async function plant(t: Context, { files = {}, outside = {}, links = {} }: Tree, reverse = false) {
  const sandbox = await realpath(await mkdtemp(join(tmpdir(), 'sbx-recipe-conformance-')));
  t.after(() => rm(sandbox, { recursive: true, force: true }));
  const root = join(sandbox, 'tree');
  await mkdir(root);
  const entries = Object.entries(files);
  for (const [name, text] of reverse ? entries.toReversed() : entries) {
    await mkdir(dirname(join(root, name)), { recursive: true });
    await writeFile(join(root, name), text);
  }
  for (const [name, text] of Object.entries(outside)) await writeFile(join(sandbox, name), text);
  for (const [name, target] of Object.entries(links)) {
    await mkdir(dirname(join(root, name)), { recursive: true });
    await symlink(join(sandbox, target), join(root, name));
  }
  return root;
}

/**
 * Declares the recipe port's conformance tests for one provider.
 *
 * @param {string} name Shown in test names.
 * @param {object} options
 * @param {{type: string, recipes: (root?: string) => object[] | Promise<object[]>}} options.provider
 * @param {object[]} [options.trees] Trees to load from: `{ name, files, count }`. A provider that
 *   reads no tree needs none.
 * @param {object[]} [options.refused] Trees it must refuse: `{ name, files, outside, links, code }`.
 * @param {(root: string) => Promise<object>} [options.load] Merges every source for a tree. The
 *   default is the core's `loadRecipes`, which knows the registered providers.
 */
export const recipeChecks = (name: string, options: Options): Suite => declare((api) => recipeSuite(api, name, options));

function recipeSuite({ describe, it }: Harness, name: string, {
  provider, trees = [{ name: 'no tree' }], refused = [], load = defaultLoad, skip = false,
}: Options) {
  describe(`recipe conformance: ${name}`, { skip }, () => {
    it('returns schema-valid recipes, within the count and size limits', async (t) => {
      assert.match(provider.type, /^[a-z][a-z0-9-]{0,31}$/);
      for (const tree of trees) {
        const list = await provider.recipes(await plant(t, tree));
        assert.ok(Array.isArray(list), tree.name);
        assert.ok(list.length <= maxRecipes, `${tree.name}: at most ${maxRecipes} recipes`);
        validate(list, provider.type);
        if (tree.count !== undefined) assert.equal(list.length, tree.count, tree.name);
        for (const recipe of list) {
          assert.ok(Buffer.byteLength(JSON.stringify(recipe)) <= maxRecipeBytes, `${recipe.image} is small`);
          assert.deepEqual(JSON.parse(JSON.stringify(recipe)), recipe, 'a recipe is plain data');
          if (recipe.file !== undefined) assert.ok(Object.hasOwn(tree.files ?? {}, recipe.file), recipe.file);
        }
      }
    });

    it('returns the same recipes in the same order every time', async (t) => {
      for (const tree of trees) {
        const first = await provider.recipes(await plant(t, tree));
        assert.deepEqual(await provider.recipes(await plant(t, tree)), first, tree.name);
        // The order belongs to the content, not to the order the files were written in.
        assert.deepEqual(await provider.recipes(await plant(t, tree, true)), first, tree.name);
      }
    });

    it('holds one recipe for an image and tag set, and gives way only to a higher source', async (t) => {
      for (const tree of trees) {
        const root = await plant(t, tree);
        const list = await provider.recipes(root);
        validate(list, provider.type);
        const keys = list.map(keyOf);
        assert.equal(new Set(keys).size, keys.length, `${tree.name}: two recipes match the same image and tags`);
        const set = await load(root);
        const rank = (source: string) => set.sources.indexOf(source);
        if (rank(provider.type) === -1) continue;
        for (const recipe of list) {
          const merged = set.recipes.find((item) => keyOf(item) === keyOf(recipe));
          assert.ok(merged && rank(merged.source) <= rank(provider.type), `${recipe.image} is kept or outranked`);
          if (merged.source === provider.type) {
            const { source, ...kept } = data(merged);
            assert.deepEqual(kept, data(recipe));
          }
          if (recipe.tags) assert.ok(recipe.tags[0]);
          const winner = set.match(recipe.tags ? `${recipe.image}:${recipe.tags[0]}` : recipe.image);
          assert.ok(winner && winner.image === recipe.image && rank(winner.source) <= rank(provider.type));
          // Inside one source, a recipe limited to the tag beats the one for every tag.
          if (recipe.tags?.[0] && winner.source === provider.type) assert.ok(winner.tags?.includes(recipe.tags[0]));
        }
      }
    });

    const none = !refused.length && 'the provider reads no tree';
    it('refuses conflicting, malformed, oversized and out-of-tree input', { skip: none }, async (t) => {
      for (const tree of refused) {
        const root = await plant(t, tree);
        // A conflict may be found by the provider or by the core when it merges the sources.
        await assert.rejects(async () => { await provider.recipes(root); await load(root); }, (error: unknown) => {
          assert.ok(error instanceof DiscoveryError, `${tree.name}: ${error instanceof Error ? error.stack : String(error)}`);
          assert.equal(error.code, tree.code, tree.name);
          for (const secret of tree.absent ?? []) assert.ok(!error.message.includes(secret), 'the error repeats no value');
          return true;
        });
      }
    });
  });
}
