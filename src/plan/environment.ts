import type { SourceLocation } from '../errors.ts';
import type { Recipes } from '../recipes/contracts.ts';
import type { Overlay } from './config.ts';
import type { Decision, Generated, Issue, Literal, Locate, PlanInventory, RuleSource, SourceRow, Variable, Work } from './contracts.ts';
import type { Generate, Scalar } from './overlay.ts';
import { primitive, type Values } from './values.ts';

type Choice = Scalar | Generate | {default: Scalar};
interface Rule extends RuleSource { action: Decision['action']; value?: Choice | undefined }
type Rules = Map<string, Map<string, Map<RuleSource['priority'], Rule>>>;
type Plans = ReadonlyMap<string, Work>;
import { isExpression } from '../compose/fields.ts';
import { entries, fail, own } from './config.ts';

export function coverEnvFiles(workload: SourceRow, config: Overlay, active: boolean, issues: Issue[]): void {
  const service = own(config.data.services, workload.id);
  const overrides = service?.envFiles ?? {};
  const declared = new Set(workload.environmentFiles.map(({ path }) => path));
  const at: Locate = (...keys) => config.at('services', workload.id, 'envFiles', ...keys);
  for (const path of Object.keys(overrides)) {
    if (!declared.has(path)) fail('STALE_SELECTOR', 'An env_file decision no longer matches the Compose declaration.', at(path));
  }
  const rows = new Map<string, Variable>();
  for (const file of workload.environmentFiles) {
    const spec = own(overrides, file.path);
    if (!spec) {
      issues.push({
        code: 'UNCOVERED_ENV_FILE', workload: workload.id, active, location: file.location,
        message: 'Declare the env_file keys or explicitly replace the file.',
      });
      continue;
    }
    file.coverage = 'replace' in spec ? 'replaced' : 'keys';
    file.decision = at(file.path);
    if (!('keys' in spec)) continue;
    file.keys = spec.keys;
    for (const key of spec.keys ?? []) {
      rows.set(key, {
        workload: workload.id, key, kind: 'missing', location: file.location,
        origin: { kind: 'env_file', declaration: at(file.path) },
      });
    }
  }
  for (const row of workload.environment) rows.set(row.key, row);
  workload.environment = [...rows.values()];
}

export function makeEnvironmentRules(inventory: PlanInventory, config: Overlay): Rules {
  const workloads = new Map(inventory.workloads.map((workload) => [
    workload.id, new Map(workload.environment.map((row) => [row.key, row])),
  ]));
  const groups = new Map<string, string[]>();
  const result: Rules = new Map();
  function add(id: string, key: string, rule: Rule): void {
    const workloadRules = result.get(id) ?? new Map<string, Map<RuleSource['priority'], Rule>>();
    result.set(id, workloadRules);
    const priorities = workloadRules.get(key) ?? new Map<RuleSource['priority'], Rule>();
    workloadRules.set(key, priorities);
    if (priorities.has(rule.priority)) {
      fail('RULE_CONFLICT', 'More than one environment rule matches the same row at equal priority.', rule.location);
    }
    priorities.set(rule.priority, rule);
  }
  for (const [index, spec] of (config.data.environment ?? []).entries()) {
    const at: Locate = (...keys) => config.at('environment', index, ...keys);
    // A list selects each of its workloads exactly, as if the rule were written once for each.
    const { services } = spec;
    const exact = typeof services === 'string' || Array.isArray(services);
    const ids = exact ? [services].flat() : services.workloads;
    const priority = exact ? 'exact' : 'group';
    const group = exact ? undefined : services.group;
    if (group) {
      const members = [...ids].sort();
      const previous = groups.get(group);
      if (previous && (previous.length !== members.length || previous.some((id, i) => members[i] !== id))) {
        fail('RULE_CONFLICT', 'A named group must have consistent membership.', at('services'));
      }
      groups.set(group, members);
    }
    for (const id of ids) {
      if (!workloads.has(id)) fail('STALE_SELECTOR', 'An environment selector names an unknown workload.', at('services'));
    }
    for (const action of ['keep', 'bind', 'generate', 'drop'] as const) {
      const selectors = spec[action];
      const choices: [string, Choice | undefined, number | string][] = Array.isArray(selectors) ? selectors.map((key, i) => [key, undefined, i])
        : entries<Choice>(selectors).map(([key, value]) => [key, value, key]);
      for (const [key, value, entry] of choices) {
        const targets = ids.filter((id) => workloads.get(id)?.has(key));
        const location = at(action, entry);
        if (!targets.length) fail('STALE_SELECTOR', 'An environment override no longer matches any source key.', location);
        for (const id of targets) add(id, key, { action, value, priority, group, location });
      }
    }
    if (spec.match) {
      const { type, origin, action } = spec.match;
      for (const id of ids) {
        for (const row of workloads.get(id)?.values() ?? []) {
          if (row.kind === 'literal' && row.origin.kind === origin && typeof row.value === type) {
            add(id, row.key, { action, priority, group, location: at('match') });
          }
        }
      }
    }
  }
  return result;
}

function literal(value: Scalar): Literal {
  return { kind: 'literal', type: primitive(value), value };
}

function defaultRule(row: Variable, workload: Work, plans: Plans): Rule | undefined {
  if (row.kind !== 'literal') return;
  const { key, value, location } = row;
  if (/(?:password|passwd|secret|token|credential|auth|(?:^|_)key(?:_|$))/i.test(key)) return;
  const setting = typeof value === 'number' || typeof value === 'boolean' ||
    (typeof value === 'string' && /^(?:-?(?:0|[1-9]\d*)(?:\.\d+)?|true|false)$/.test(value));
  const logical = typeof value === 'string' ? plans.get(value) : undefined;
  const provider = logical?.run === 'fake' && logical.replacement ? plans.get(logical.replacement) : logical;
  const dependencyDns = typeof value === 'string' && workload.run === 'container' && provider?.run === 'container' &&
    /^[a-z0-9][a-z0-9-]*$/i.test(value) && workload.dependencies.some(({ target }) => target === value);
  if (setting || dependencyDns) {
    return { action: 'keep', priority: 'default', name: setting ? 'literal setting' : 'dependency DNS name', location };
  }
  return undefined;
}

function keptValue(row: Variable, rule: Rule, compose: boolean): Literal {
  const explicit = typeof rule.value === 'object' && 'default' in rule.value ? rule.value.default : undefined;
  if (explicit !== undefined) {
    const match = typeof row.value === 'string' && /^\$\{[A-Za-z_][\w]*:-([^$`{}\r\n]*)\}$/.exec(row.value);
    if (!match || row.kind !== 'expression' || match[1] !== String(explicit) || isExpression(explicit)) {
      fail('INVALID_KEEP', 'Approve the identical literal in a simple source default expression.', rule.location);
    }
    return literal(explicit);
  }
  if (row.kind !== 'literal' || row.value == null) fail('INVALID_KEEP', 'Keeping this row requires an approved literal default or a different decision.', rule.location);
  const value = compose && typeof row.value === 'string' ? row.value.replaceAll('$$', '$') : row.value;
  return literal(value);
}

export function classifyEnvironment(inventory: PlanInventory, plans: Plans, config: Overlay, rules: Rules,
  defaults: string, issues: Issue[], values: Values, recipes: Recipes): void {
  const generated = new Map<string, Generate>();
  function generation(spec: Generate, location: SourceLocation): Generated {
    const previous = generated.get(spec.id);
    if (previous && (previous.bytes !== spec.bytes || previous.encoding !== spec.encoding)) {
      fail('GENERATION_CONFLICT', 'Consumers of a generated ID must agree on its byte count and encoding.', location);
    }
    generated.set(spec.id, spec);
    return { kind: 'generated', type: 'string', ...spec };
  }
  for (const source of inventory.workloads) {
    const workload = plans.get(source.id);
    if (!workload) fail('INVALID_REFERENCE', 'Missing workload classification.', source.location);
    const job = own(config.data.jobs, workload.id);
    const override = own(config.data.services, workload.id);
    const useDefaults = defaults === 'compose-local' && workload.origin === 'compose';
    const at: Locate = (...keys) => config.at('services', workload.id, ...keys);
    const ruleTable = rules.get(workload.id);
    const known = new Set(source.environment.map(({ key }) => key));
    const additions = entries(override?.addEnv);
    for (const [key] of additions) {
      if (known.has(key)) fail('ENV_COLLISION', 'An added environment key collides with a source key.', at('addEnv', key));
    }
    for (const row of source.environment) {
      const { key, location, origin } = row;
      const priorities = ruleTable?.get(key);
      const rule: Rule | undefined = priorities?.get('exact') ?? priorities?.get('group')
        ?? (job && { action: 'bind', value: own(job.environment, key), priority: 'exact', location })
        ?? (useDefaults ? defaultRule(row, workload, plans) : undefined);
      if (!rule) {
        issues.push({
          code: 'UNCOVERED_ENVIRONMENT', workload: source.id, key, active: workload.active, location, origin,
          message: 'Choose keep, bind, generate or drop for this source key.',
        });
        continue;
      }
      const { action, value, ...ruleSource } = rule;
      const decision: Decision = { key, action, location, origin, rule: ruleSource };
      if (action === 'keep') decision.value = keptValue(row, rule, workload.origin === 'compose');
      if (action === 'bind') {
        if (value === undefined || typeof value === 'object') fail('INVALID_INPUT', 'Expected a scalar binding.', rule.location);
        decision.value = values.compile(value, workload, rule.location, { identityPassword: true });
      }
      if (action === 'generate') {
        if (typeof value !== 'object' || !('id' in value)) fail('INVALID_INPUT', 'Expected a generation rule.', rule.location);
        decision.value = generation(value, rule.location);
      }
      workload.environment.push(decision);
    }
    for (const [key, value] of additions) {
      const location = at('addEnv', key);
      workload.environment.push({
        key, action: 'bind', location, origin: { kind: 'overlay' }, rule: { priority: 'exact', location },
        value: values.compile(value, workload, location, { identityPassword: true }),
      });
      known.add(key);
    }
    if (useDefaults && workload.run === 'container' && !workload.build) {
      const recipe = recipes.match(workload.image);
      if (!recipe) continue;
      workload.recipe = recipe.image;
      for (const { key, ...spec } of recipe.generated) {
        if (known.has(key)) continue;
        const location = workload.location;
        workload.environment.push({
          key, action: 'generate', location, origin: { kind: 'recipe' },
          rule: { priority: 'default', name: recipe.image, location },
          // A colon separates internal IDs from all user-declared generation IDs.
          value: generation({ id: `recipe:${workload.id}:${key}`, ...spec }, location),
        });
      }
    }
  }
}
