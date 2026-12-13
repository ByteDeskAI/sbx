import { lstat } from 'node:fs/promises';
import { DiscoveryError } from '../errors.js';
import { readOverlay } from '../plan/config.js';
import { defaultGrantStore, defaultRunStore } from '../stores.js';
import { engineFlags, instanceOptions, loadWiring, openInstance, resolvePort, resolveProviders } from '../wiring/index.js';
import { checkRun } from './checks.js';
import { RunError } from './errors.js';
import { readRunLogins } from './logins.js';
import { readRunLog } from './logs.js';
import { listRuns, runWorkloads } from './runtime.js';
import { readRunStatus, watchRunEvents } from './status.js';
import { collectRuns, downRun } from './supervisor.js';
import { runVersion, scopedTree } from './store.js';

const absent = (path) => lstat(path).then(() => false, (error) => {
  if (error.code === 'ENOENT') return true;
  throw error;
});

// The default run store appears with the first `up`. A store the caller names must exist.
async function beforeFirstRun(command, values) {
  if (!values.all) await scopedTree(values.tree);
  if (command === 'ls') return { version: runVersion, runs: [], pending: [] };
  if (command === 'gc') return { version: runVersion, apply: Boolean(values.apply), candidates: [], results: [] };
  throw new DiscoveryError('RUN_NOT_FOUND', 'No run has been recorded yet.');
}

export async function runCommand(command, values, id, launcher, onReady, write) {
  const options = { store: values['run-store'] ?? defaultRunStore(), tree: values.tree, all: values.all, id };
  if (command !== 'up' && values['run-store'] === undefined && await absent(options.store)) {
    return beforeFirstRun(command, values);
  }
  if (command === 'ls') return listRuns(options);
  if (command === 'logins') return readRunLogins(options);
  if (command === 'logs') return readRunLog(options);
  if (command === 'check') return checkRun(options);
  if (command === 'status') {
    if (!values.watch) return readRunStatus(options);
    const stop = new AbortController();
    const cancel = () => stop.abort();
    process.on('SIGINT', cancel);
    try {
      return await watchRunEvents({ ...options, signal: stop.signal, write });
    } finally {
      process.off('SIGINT', cancel);
    }
  }

  const flags = engineFlags(values);
  if (command !== 'up') return cleanUp(command, options, values, flags);
  // Only `up` reads the checkout's settings.
  const effectiveProfile = values.profile ?? await scopedTree(values.tree)
    .then((root) => readOverlay(root, values.config, { check: false }))
    .then(({ data }) => (typeof data?.defaultProfile === 'string' ? data.defaultProfile : undefined))
    .catch(() => undefined);
  const providers = await resolveProviders({
    tree: values.tree, profile: effectiveProfile, flags, pluginStore: values['plugin-store'],
  });
  const engine = providers.open('runtime');
  // The platform's own evidence source is the default. Another one is used only when settings bind it.
  const evidence = providers.evidence.source.layer === 'builtin' ? undefined : providers.open('evidence');
  const stop = new AbortController();
  const cancel = () => stop.abort();
  process.on('SIGINT', cancel);
  process.on('SIGTERM', cancel);
  try {
    let reported = false;
    const authority = {
      launcher, grantStore: values['grant-store'] ?? defaultGrantStore(), providers: providers.records,
      plugins: providers.plugins, pluginStore: values['plugin-store'], imageSettings: instanceOptions(providers.wiring),
    };
    const { record, issues } = await runWorkloads(values, authority, {
      ...options, engine, processes: providers.open('processes'), createStore: values['run-store'] === undefined,
      ...(evidence && { verifyListener: evidence.listenerOwned }),
      signal: stop.signal, onReady: (result) => { reported = true; onReady(result); },
    });
    if (issues.length) throw new RunError('RUN_CLEANUP_PENDING', 'The run stopped with cleanup pending.',
      { runId: record.id, log: record.summary?.log, issues });
    if (reported) return undefined;
    const { id, generation, revision, status } = record;
    return { version: runVersion, id, generation, revision, status, seeds: record.summary?.seeds };
  } finally {
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
    engine?.close();
    await evidence?.close?.();
  }
}

// `down` and `gc` follow the journal: each run names the provider that made it, and that provider is
// reopened. `--docker-socket` overrides the recorded engine. The machine's settings must still parse,
// but their bindings are used only for a run recorded before providers were journaled. The
// checkout's settings are never read.
async function cleanUp(command, options, values, flags) {
  const wiring = await loadWiring({
    tree: values.tree, profile: values.profile, flags, repo: false, pluginStore: values['plugin-store'],
  });
  const opened = [];
  const open = (instance) => {
    const runtime = openInstance(wiring, instance);
    if (runtime) opened.push(runtime);
    return runtime;
  };
  let bound;
  const legacy = () => bound ??= {
    engine: open(resolvePort(wiring, 'runtime').instance), processes: open(resolvePort(wiring, 'processes').instance),
  };
  try {
    const cleanup = { ...options, engine: flags.runtime && open(flags.runtime), registry: wiring.registry, legacy };
    return command === 'down'
      ? { version: runVersion, ...await downRun(cleanup) }
      : await collectRuns({ ...cleanup, apply: values.apply });
  } finally {
    for (const runtime of opened) runtime.close?.();
  }
}
