import { compilePlan } from '../plan/compiler.js';
import { readTree } from '../tree.ts';
import { listRecipes } from './index.js';

// Without a tree, the result lists the built-in recipes. With one, it adds the repo's own
// recipes and the installed recipe packs, and shows which recipe each image in the source matched.
export async function recipeReport({ tree, 'plugin-store': store } = {}) {
  if (tree === undefined) return listRecipes();
  const { root } = await readTree(tree);
  let workloads = [];
  try {
    ({ inventory: { workloads } } = await compilePlan({ tree, draft: true, 'plugin-store': store }));
  } catch (error) {
    if (error.code !== 'COMPOSE_NOT_FOUND') throw error;
  }
  return listRecipes({ root, workloads, plugins: { store, roots: [root] } });
}
