export { maxRecipeBytes, maxRecipes } from '../../src/conformance/recipes.ts';
import { recipeChecks } from '../../src/conformance/recipes.ts';
import { register } from './register.ts';

/** Registers the recipe port's conformance tests with `node:test`. The checks live in src/conformance/recipes.ts. */
export const recipeConformance = (name: string, options: Parameters<typeof recipeChecks>[1]): void => register(recipeChecks(name, options));
