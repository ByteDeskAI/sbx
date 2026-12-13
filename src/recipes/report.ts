import type { Report, Workload } from './contracts.ts';
import { DiscoveryError } from '../errors.ts';
interface Options { tree?: string; 'plugin-store'?: string }
function hasInventory(value: unknown): value is { inventory: { workloads: Workload[] } } {
  return !!value && typeof value === 'object' && 'inventory' in value && !!value.inventory &&
    typeof value.inventory === 'object' && 'workloads' in value.inventory && Array.isArray(value.inventory.workloads) &&
    value.inventory.workloads.every((row: unknown) => !!row && typeof row === 'object' && 'id' in row &&
      typeof row.id === 'string' && (!('image' in row) || typeof row.image === 'string'));
}
import { compilePlan } from '../plan/compiler.js';
import { readTree } from '../tree.ts';
import { listRecipes } from './index.ts';

// Without a tree, the result lists the built-in recipes. With one, it adds the repo's own
// recipes and the installed recipe packs, and shows which recipe each image in the source matched.
export async function recipeReport({ tree, 'plugin-store': store }: Options = {}): Promise<Report> {
  if (tree === undefined) return listRecipes();
  const { root } = await readTree(tree);
  let workloads: Workload[] = [];
  try {
    const plan: unknown = await compilePlan({ tree, draft: true, plugins: { store } });
    if (!hasInventory(plan)) throw new TypeError('Missing plan inventory.');
    workloads = plan.inventory.workloads;
  } catch (error) {
    if (!(error instanceof DiscoveryError) || error.code !== 'COMPOSE_NOT_FOUND') throw error;
  }
  return listRecipes({ root, workloads, plugins: { ...(store !== undefined && {store}), roots: [root] } });
}
