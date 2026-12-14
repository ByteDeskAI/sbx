import type { Report, Workload } from './contracts.ts';
import { DiscoveryError } from '../errors.ts';
interface Options { tree?: string; 'plugin-store'?: string }
import { compilePlan } from '../plan/compiler.ts';
import { readTree } from '../tree.ts';
import { listRecipes } from './index.ts';

// Without a tree, the result lists the built-in recipes. With one, it adds the repo's own
// recipes and the installed recipe packs, and shows which recipe each image in the source matched.
export async function recipeReport({ tree, 'plugin-store': store }: Options = {}): Promise<Report> {
  if (tree === undefined) return listRecipes();
  const { root } = await readTree(tree);
  let workloads: Workload[] = [];
  try {
    const plan = await compilePlan({ tree, draft: true, plugins: store === undefined ? {} : { store } });
    workloads = plan.inventory.workloads;
  } catch (error) {
    if (!(error instanceof DiscoveryError) || error.code !== 'COMPOSE_NOT_FOUND') throw error;
  }
  return listRecipes({ root, workloads, plugins: { ...(store !== undefined && {store}), roots: [root] } });
}
