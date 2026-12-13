import type { Options, PluginProvider } from './provider.ts';
import type { DataObject } from '../compose/yaml.ts';
type Pack = PluginProvider<'recipe-pack'>;
interface Recipes {
  readonly type: string;
  readonly name?: string;
  readonly plugin: Pack['plugin'];
  recipes(): Promise<DataObject[]>;
}
import { DiscoveryError } from '../errors.ts';
import { passedPlugins } from './provider.ts';

export const packLimits = Object.freeze({ recipes: 64, recipeBytes: 64 * 1024 });

// A pack answers one call with data. The schema bounded the count. Each recipe is held to the size
// of a recipe file here, and to schema/recipe-v1alpha1.json by the recipe port.
async function packRecipes(provider: Pack): Promise<DataObject[]> {
  const session = await provider.open();
  try {
    const { recipes } = await session.recipes({});
    for (const recipe of recipes) {
      if (Buffer.byteLength(JSON.stringify(recipe)) > packLimits.recipeBytes) {
        throw Object.assign(new DiscoveryError('RECIPE_LIMIT', `A recipe of the pack "${provider.type}" is larger than ` +
          `${packLimits.recipeBytes} bytes.`), { plugin: provider.type });
      }
    }
    return recipes;
  } finally {
    await session.close();
  }
}

/**
 * The recipe port, filled by installed recipe packs. Every pack that passed `plugin test` is used,
 * in name order. A pack returns recipe data only: it cannot run a command or add a file.
 */
export async function recipePacks(plugins?: Options): Promise<Recipes[]> {
  // A process confined to the tree by Node's permission model cannot see the machine's store. It has no packs.
  const passed = await passedPlugins('recipe-pack', plugins).catch((error: unknown) => {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'ERR_ACCESS_DENIED') throw error;
    return [];
  });
  return passed
    .map((provider) => ({ type: provider.type, plugin: provider.plugin, recipes: () => packRecipes(provider) }));
}

/** One pack as a recipe provider, for `plugin test`. */
export const packProvider = (provider: Pack): Recipes => ({ type: 'pack', name: provider.type, plugin: provider.plugin, recipes: () => packRecipes(provider) });
