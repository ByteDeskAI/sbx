import type { Layer, Loaded, Located, Providers, Reader, Recipe, Recipes, Report, Request, Selected, Selection } from './contracts.ts';
import type { SourceLocation } from '../errors.ts';
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { Ajv } from 'ajv';
import schema from '../../schema/recipe-v1alpha1.json' with { type: 'json' };
import { decodeYaml, toData } from '../compose/yaml.ts';
import { DiscoveryError } from '../errors.ts';
import { confinedPath, readText } from '../files.ts';
import { recipePacks } from '../plugins/recipe-pack.ts';
import { createRegistry } from '../providers/registry.ts';
import mariadb from './builtin/mariadb.json' with { type: 'json' };
import mysql from './builtin/mysql.json' with { type: 'json' };
import postgres from './builtin/postgres.json' with { type: 'json' };
import redis from './builtin/redis.json' with { type: 'json' };

// Recipes are data. A recipe provider is only a place to load them from, so adding an image is a
// new file checked against schema/recipe-v1alpha1.json and never a code change.
export const recipeProviders = createRegistry<Reader>('recipe', ['recipes']);

export const repoRecipeDirectory = '.sbx/recipes';
const maxRecipeFiles = 64;
const maxRecipeBytes = 64 * 1024;
const validate = new Ajv({ allErrors: true, ownProperties: true, strict: true, strictRequired: false }).compile<Recipe>(schema);

export function checkRecipe(recipe: unknown, origin: string, location?: SourceLocation): Recipe {
  if (!validate(recipe)) {
    throw new DiscoveryError('RECIPE_INVALID', `The ${origin} recipe does not match the recipe/v1alpha1 schema.`, location);
  }
  return recipe;
}

const builtins = (): Recipe[] => [redis, postgres, mysql, mariadb].map(recipe => checkRecipe(recipe, 'builtin'));
recipeProviders.register({ type: 'builtin', recipes: builtins });

// A repo can only propose recipes. They are read as static data, and every value a recipe adds
// appears in the plan, so a changed recipe needs the same review as a changed overlay.
recipeProviders.register({
  type: 'repo',
  async recipes(root) {
    if (!root) return [];
    const directory = join(root, repoRecipeDirectory);
    const location = { file: repoRecipeDirectory, line: 1, column: 1 };
    try {
      await lstat(directory);
    } catch (error) {
      if (error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return [];
      throw error;
    }
    const names = (await readdir(await confinedPath(root, directory, 'directory', location)))
      .filter((name) => /^[A-Za-z0-9][A-Za-z0-9._-]*\.(?:ya?ml|json)$/.test(name)).sort();
    if (names.length > maxRecipeFiles) {
      throw new DiscoveryError('RECIPE_LIMIT', `A repo can hold at most ${maxRecipeFiles} recipe files.`, location);
    }
    const recipes = [];
    for (const name of names) {
      const file = repoRecipeDirectory + '/' + name;
      const at = { file, line: 1, column: 1 };
      const path = await confinedPath(root, join(directory, name), 'file', at);
      const document = decodeYaml(await readText(path, maxRecipeBytes, at), file, { redactErrors: true });
      recipes.push({ ...checkRecipe(toData(document), 'repo', at), file });
    }
    return recipes;
  },
});

// Repo recipes beat packs, and packs beat built-ins. Packs arrive with recipe pack plug-ins.
export const packSource = 'pack';

const official = (image?: string) => image?.replace(/^(?:docker\.io\/)?library\//, '');

// Matches an official image with or without docker.io/library/, a tag or a digest.
export function isOfficial(image: string | undefined, name: string): boolean {
  const normalized = official(image);
  if (!normalized) return false;
  return normalized === name || normalized.startsWith(`${name}:`) || normalized.startsWith(`${name}@`);
}

function tagOf(image: string, name: string) {
  const rest = official(image)?.slice(name.length);
  return rest?.startsWith(':') ? rest.slice(1).split('@')[0] : undefined;
}

const tagMatches = (tag: string | undefined, wanted: string) => tag === wanted || tag?.startsWith(wanted + '.') || tag?.startsWith(wanted + '-');

function recipeSet(lists: Layer[]): Recipes {
  const seen = new Map<string, string>();
  const recipes: Selected[] = [];
  for (const [source, list] of lists) {
    for (const { file, pack, ...recipe } of list) {
      const key = JSON.stringify([recipe.image, [...(recipe.tags ?? [])].sort()]);
      const previous = seen.get(key);
      if (previous === source) {
        throw new DiscoveryError('RECIPE_CONFLICT', `Two ${source} recipes match the image "${recipe.image}" with the same tags.`,
          file ? { file, line: 1, column: 1 } : undefined);
      }
      if (previous) continue; // An earlier source wins.
      seen.set(key, source);
      recipes.push(Object.freeze({ ...recipe, source, ...(file && { file }), ...(pack && { pack }) }));
    }
  }
  return {
    sources: lists.map(([source]) => source),
    recipes,
    // The highest source that knows the image decides. Inside it, a recipe limited to the tag
    // beats one for every tag.
    match(image) {
      if (!image) return undefined;
      for (const [source] of lists) {
        const candidates = recipes.filter((recipe) => recipe.source === source && isOfficial(image, recipe.image));
        const tag = candidates[0] ? tagOf(image, candidates[0].image) : undefined;
        const exact = candidates.find(({ tags }) => tags?.some((wanted) => tagMatches(tag, wanted)));
        const general = candidates.find(({ tags }) => !tags);
        if (exact ?? general) return exact ?? general;
      }
      return undefined;
    },
  };
}

/**
 * Merges every recipe source for a tree. `plugins` is `{ store, roots, pins }` and adds the recipe
 * packs installed on this machine. Without it no pack is asked. A pack returns data only: each
 * recipe passes the same schema as a repo file, and a pack can never replace a repo recipe.
 * `plugins.packs` gives the packs directly, for `plugin test`.
 */
export async function loadRecipes(root?: string, plugins?: Selection, providers: Providers = recipeProviders.snapshot()): Promise<Loaded> {
  const packs = plugins?.packs ?? (plugins ? await recipePacks(plugins) : []);
  const packed: Located[] = [];
  for (const pack of packs) {
    for (const recipe of await pack.recipes()) packed.push({ ...checkRecipe(recipe, `${pack.type} pack`), pack: pack.type });
  }
  const builtin = await providers.get('builtin').recipes(root);
  for (const recipe of builtin) checkRecipe(recipe, 'builtin');
  const repo = await providers.get('repo').recipes(root);
  for (const {file: _file, ...recipe} of repo) checkRecipe(recipe, 'repo');
  const layers: Layer[] = [['repo', repo]];
  if (packs.length) layers.push([packSource, packed]);
  layers.push(['builtin', builtin]);
  const set = recipeSet(layers);
  return { ...set, plugins: packs.map(({ plugin }) => plugin) };
}

const builtin = recipeSet([['builtin', builtins()]]);

export const matchRecipe = (image?: string): Selected | undefined => builtin.match(image);

export async function listRecipes({ root, workloads = [], plugins }: Request = {}): Promise<Report> {
  const set = root ? await loadRecipes(root, plugins) : builtin;
  return {
    version: 1,
    sources: set.sources,
    recipes: set.recipes.map(({ image, tags, generated, seeder, ports, probe, storage, connection, source, file, pack }) => ({
      image, ...(tags && { tags }), source, ...(file && { file }), ...(pack && { pack }), generated: generated.map(({ key }) => key),
      ...(seeder && { seeder }), ...(ports && { ports }), ...(probe && { probe }), ...(storage && { storage }),
      ...(connection && { connection: Object.keys(connection).sort() }),
    })),
    matches: workloads.flatMap(({ id, image }) => {
      if (!image) return [];
      const recipe = set.match(image);
      return { workload: id, image, ...(recipe ? { recipe: recipe.image, source: recipe.source } : { recipe: null }) };
    }),
  };
}
