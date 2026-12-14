import type { Overlay } from './config.ts';
import type { Locate, Warning, Work } from './contracts.ts';
import { entries, fail, own } from './config.ts';

const ignored = (type: string) => `No runtime provider of type "${type}" is registered. Its engine options are not checked or used.`;

/**
 * Engine-only tuning. A workload's `engineOptions.<type>` is checked by the schema that engine type
 * owns, whichever engine is bound. Options for a type this machine does not know stay in the plan,
 * unchecked and unused, and give a located warning.
 */
export async function compileEngineOptions(plans: ReadonlyMap<string, Work>, config: Overlay): Promise<Warning[]> {
  const warnings: Warning[] = [];
  const declared = [...plans.values()].map((plan) => [plan, own(config.data.services, plan.id)?.engineOptions] as const)
    .filter(([, options]) => options !== undefined);
  if (!declared.length) return warnings;
  // Loaded only for a plan that names engine options, so every other plan compiles as before.
  const [{ engineOptionErrors, runtimeProviders }, { schemaLocation }] =
    await Promise.all([import('../run/providers.js'), import('../wiring/settings.ts')]);
  const providers = runtimeProviders.snapshot();
  for (const [plan, options] of declared) {
    if (!options) continue;
    const at: Locate = (...keys) => config.at('services', plan.id, 'engineOptions', ...keys);
    for (const [type, settings] of entries(options)) {
      if (!providers.has(type)) {
        warnings.push({
          code: 'ENGINE_OPTIONS_IGNORED', workload: plan.id, engine: type, location: at(type), message: ignored(type),
        });
        continue;
      }
      const errors = engineOptionErrors(providers.get(type), settings);
      if (errors) {
        fail('INVALID_ENGINE_OPTIONS', `These options are not on the allow-list of the ${type} engine.`,
          schemaLocation(errors, (...keys) => at(type, ...keys)));
      }
    }
    plan.engineOptions = options;
  }
  return warnings;
}
