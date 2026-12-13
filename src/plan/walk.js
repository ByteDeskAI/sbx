import { entries } from './config.js';

// The one walk over a compiled plan. It visits every part in a fixed order: workloads, inputs, listeners,
// routes, checks, jobs, identities, then the capabilities and the inventory, which repeat plan data.
//
// Entity hooks observe the plan's own objects: workload, input, listener, route, check, job, identity.
// Two hooks see every position that can hold user data. Each receives the item and its path:
//   value(value, at)  a compiled value: literal, reference, template or generated.
//   raw(data, at)     data that never went through the value compiler, such as source commands, input
//                     defaults and seed skip rules.
// A value or raw hook may return a replacement. The walk returns a copy of the plan that holds the
// replacements, so a reader of that copy cannot miss a position the walk knows.
export function walkPlan(plan, visitor = {}) {
  const value = (item, ...at) => item && typeof item === 'object' ? visitor.value?.(item, at) ?? item : item;
  const raw = (item, ...at) => item === undefined ? item : visitor.raw?.(item, at) ?? item;
  const command = (item, ...at) => Array.isArray(item)
    ? item.map((part, index) => typeof part === 'string' ? raw(part, ...at, index) : value(part, ...at, index))
    : typeof item === 'string' ? raw(item, ...at) : item;
  const record = (object, change) => Object.fromEntries(entries(object).map(([key, item]) => [key, change(item, key)]));
  // A copy keeps the key order of its source and gains no keys, so walking alone changes nothing.
  const patch = (object, changes) => {
    const copy = { ...object };
    for (const [key, change] of Object.entries(changes)) {
      if (Object.hasOwn(object, key)) copy[key] = change(object[key]);
    }
    return copy;
  };
  const each = (change) => (rows) => rows.map(change);
  // Data whose shape another party owns. Every scalar in it is raw.
  const deep = (item, ...at) => Array.isArray(item) ? item.map((part, index) => deep(part, ...at, index))
    : item && typeof item === 'object' ? record(item, (part, key) => deep(part, ...at, key)) : raw(item, ...at);

  const endpoint = (item, ...at) => item && patch(item, { port: (port) => value(port, ...at, 'port') });
  const probe = (item, ...at) => item && patch(item, {
    test: (test) => command(test, ...at, 'test'),
    argv: (argv) => command(argv, ...at, 'argv'),
    url: (url) => value(url, ...at, 'url'),
  });
  const listener = (item, ...at) => patch(endpoint(item, ...at), {
    tls: (tls) => tls?.provider ? {
      ...tls, provider: patch(tls.provider, { argv: (argv) => command(argv, ...at, 'tls', 'provider', 'argv') }),
    } : tls,
  });
  const job = (item, ...at) => patch(item, {
    seed: (seed) => seed && patch(seed, {
      tables: (tables) => record(tables, (rule, name) => patch(rule, { skip: (skip) => raw(skip, ...at, 'seed', 'tables', name) })),
    }),
  });

  function workload(item) {
    visitor.workload?.(item);
    const at = ['workloads', item.id];
    return patch(item, {
      argv: (argv) => command(argv, ...at, 'argv'),
      argvData: (argv) => command(argv, ...at, 'argvData'),
      entrypoint: (argv) => command(argv, ...at, 'entrypoint'),
      endpoint: (binding) => endpoint(binding, ...at, 'endpoint'),
      probe: (test) => probe(test, ...at, 'probe'),
      environment: each((row) => patch(row, { value: (data) => value(data, ...at, 'environment', row.key) })),
      outputs: (outputs) => record(outputs, (spec, key) =>
        patch(spec, { from: (from) => raw(from, ...at, 'outputs', key, 'from') })),
      outputValues: (outputs) => record(outputs, (output, key) =>
        patch(output, { value: (data) => value(data, ...at, 'outputValues', key) })),
      engineOptions: (engines) => record(engines, (options, engine) => deep(options, ...at, 'engineOptions', engine)),
    });
  }

  function input(item, id) {
    visitor.input?.(item, id);
    return patch(item, {
      default: (data) => raw(data, 'inputs', id, 'default'),
      value: (data) => raw(data, 'inputs', id, 'value'),
      values: (values) => values.map((data, index) => raw(data, 'inputs', id, 'values', index)),
    });
  }

  function check(item) {
    visitor.check?.(item);
    const at = ['checks', item.id];
    return patch(item, {
      argv: (argv) => command(argv, ...at, 'argv'),
      url: (url) => value(url, ...at, 'url'),
      bodyIncludes: (text) => raw(text, ...at, 'bodyIncludes'),
      environment: (rows) => record(rows, (data, key) => value(data, ...at, 'environment', key)),
    });
  }

  const observed = (hook, change = (item) => item) => each((item) => {
    visitor[hook]?.(item);
    return change(item);
  });
  const scope = (name, change) => each((row) => change(row, ['capabilities', name, row.id]));

  return patch(plan, {
    workloads: each(workload),
    inputs: (inputs) => record(inputs, input),
    instance: (instance) => patch(instance, {
      listeners: observed('listener', (item) => listener(item, 'instance', 'listeners', item.id)),
    }),
    routes: observed('route'),
    checks: each(check),
    jobs: observed('job', (item) => job(item, 'jobs', item.id)),
    identities: observed('identity'),
    capabilities: (capabilities) => patch(capabilities, {
      native: scope('native', (row, at) => patch(row, {
        executable: (name) => raw(name, ...at, 'executable'),
        endpoint: (binding) => endpoint(binding, ...at, 'endpoint'),
      })),
      listeners: scope('listeners', (row, at) => listener(row, ...at)),
      jobs: scope('jobs', (row, at) => job(row, ...at)),
      probes: scope('probes', (row, at) => patch(row, { probe: (test) => probe(test, ...at, 'probe') })),
      checks: scope('checks', (row, at) => patch(row, {
        executable: (name) => raw(name, ...at, 'executable'),
        url: (url) => value(url, ...at, 'url'),
      })),
    }),
    // The inventory is source data. Its commands, health tests and environment values are raw.
    inventory: (inventory) => patch(inventory, {
      workloads: each((source) => {
        const at = ['inventory', 'workloads', source.id];
        return patch(source, {
          command: (argv) => command(argv, ...at, 'command'),
          entrypoint: (argv) => command(argv, ...at, 'entrypoint'),
          health: (test) => probe(test, ...at, 'health'),
          environment: each((row) => patch(row, { value: (data) => raw(data, ...at, 'environment', row.key) })),
        });
      }),
    }),
  });
}
