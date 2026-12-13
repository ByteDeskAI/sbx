import { fail } from './config.ts';
import { isSelected } from './workloads.js';

export function runnable(plan) {
  return plan && ['native', 'container', 'seed'].includes(plan.run);
}

export function checkCycles(nodes, edgesFor, code, message) {
  const finished = new Set();
  for (const id of nodes) {
    if (finished.has(id)) continue;
    const active = new Set([id]);
    const stack = [{ id, iterator: edgesFor(id)[Symbol.iterator]() }];
    while (stack.length) {
      const frame = stack.at(-1);
      const next = frame.iterator.next();
      if (next.done) {
        stack.pop();
        active.delete(frame.id);
        finished.add(frame.id);
        continue;
      }
      const { target, location } = next.value;
      if (active.has(target)) fail(code, message, location);
      if (!finished.has(target)) {
        active.add(target);
        stack.push({ id: target, iterator: edgesFor(target)[Symbol.iterator]() });
      }
    }
  }
}

export function checkGraph(plans, sources, profiles, chosen, config) {
  for (const plan of plans.values()) {
    if (plan.run === 'exclude') continue;
    if (plan.run === 'fake') {
      const replacement = plans.get(plan.replacement);
      if (!runnable(replacement) || replacement.role !== 'long-running') {
        fail('INVALID_REPLACEMENT', 'A fake must name a runnable long-running replacement.', config.at('services', plan.id, 'replacement'));
      }
      if (replacement.run === 'container' && plan.active) {
        (replacement.networkAliases ??= []).push(plan.id);
      }
      plan.dependencies.push({
        target: replacement.id, condition: 'started', required: true, restart: false,
        location: config.at('services', plan.id, 'replacement'),
      });
    }
    for (const edge of [...plan.dependencies, ...plan.references]) {
      const target = plans.get(edge.target);
      if (!target || !target.run || target.run === 'exclude') {
        fail('INVALID_DEPENDENCY', 'The dependency must target a runnable workload. Remove or rewire excluded dependencies explicitly.', edge.location);
      }
      if (target.run === 'fake') edge.effectiveTarget = target.replacement;
      if (typeof edge.required !== 'boolean' || typeof edge.restart !== 'boolean') {
        fail('UNRESOLVED_SOURCE', 'Compose dependency options must be literal.', edge.location);
      }
      if (edge.condition === 'completedSuccessfully' && target.role !== 'job' && target.origin !== 'compose') {
        fail('INVALID_DEPENDENCY', 'A success dependency requires a job or a Compose workload that exits.', edge.location);
      }
      if (plan.stage === 'build' && target.stage !== 'build' ||
          (plan.stage !== 'afterReady' && target.stage === 'afterReady')) {
        fail('INVALID_DEPENDENCY', 'A dependency cannot be scheduled after its consumer.', edge.location);
      }
    }
  }
  const edges = (plan) => plan?.run === 'exclude' || !plan ? [] : [...plan.dependencies, ...plan.references];
  checkCycles(plans.keys(), (id) => edges(plans.get(id)), 'DEPENDENCY_CYCLE', 'The workload graph contains a cycle.');
  for (const profile of profiles.values()) {
    const active = new Set(sources.filter((source) => isSelected(source, profile)).map(({ id }) => id));
    for (const id of active) {
      const plan = plans.get(id);
      for (const edge of edges(plan)) {
        if (edge.required && !active.has(edge.target)) {
          fail('INVALID_DEPENDENCY', 'A required dependency is disabled in a known profile.', edge.location);
        }
      }
      if (profile === chosen) {
        plan.dependencies = plan.dependencies.filter((edge) => edge.required || active.has(edge.target));
        plan.references = plan.references.filter((edge) => edge.required || active.has(edge.target));
      }
    }
  }
}
