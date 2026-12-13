export { maxRecipeBytes, maxRecipes } from '../../src/conformance/recipes.js';
import { recipeChecks } from '../../src/conformance/recipes.js';
import { register } from './register.ts';

/** Registers the recipe port's conformance tests with `node:test`. The checks live in src/conformance/recipes.js. */
export const recipeConformance = (name, options) => register(recipeChecks(name, options));
