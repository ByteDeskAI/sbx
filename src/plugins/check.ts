import type { PluginProvider, Options } from './provider.ts';
import type { PluginKind } from './protocol.ts';
import type { Session } from './methods.ts';
import type { Installation } from './store.ts';

type Check = Awaited<ReturnType<typeof runCheck>>;
interface PortReport { checks: Check[]; skipped: string[] }
interface PluginReport extends PortReport {
  version: number; name: string; kind: PluginKind; pluginVersion: string; sha256: string;
  conformance: 'ran'; suite: typeof suiteVersion; selectable: boolean;
}
type ExtraSuite = (session: Session<PluginKind>, plugin: Installation) => Promise<Check[]>;
type SelfCheck<K extends PluginKind> = [string, (session: Session<K>) => Promise<void>];
function refusedByPlugin(error: unknown): error is DiscoveryError {
  return error instanceof DiscoveryError && error.code === 'PLUGIN_ERROR';
}
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { evidenceChecks } from '../conformance/evidence.ts';
import { runCheck, runSuite } from '../conformance/harness.ts';
import { recipeChecks } from '../conformance/recipes.ts';
import { pluginRuntimeChecks } from '../conformance/runtime.ts';
import { pluginSeederChecks } from '../conformance/seeder.ts';
import { checkLocations, checkRows } from '../conformance/source.ts';
import { DiscoveryError } from '../errors.ts';
import { loadRecipes, packSource } from '../recipes/index.js';
import { maxStatement } from '../seed/client.ts';
import { runnerLimits } from './check-runner.ts';
import { pluginEvidence } from './evidence.ts';
import { readManifest } from './manifest.ts';
import { pluginProvider } from './provider.ts';
import { inventoryRows } from './reader.ts';
import { packProvider } from './recipe-pack.ts';
import { openPluginRuntime } from './runtime.ts';
import { installedPlugin, recordConformance, storeVersion, suiteVersion } from './store.ts';

/**
 * A seam for further checks. A suite is `async (session, plugin) => checks`, where each check is
 * `{ id, status: 'passed' | 'failed', code?, message? }`. Register one per plug-in kind, for
 * example `conformanceSuites.set('reader', mySuite)`. `plugin test` runs it beside the port's own
 * conformance checks below.
 */
export const conformanceSuites = new Map<PluginKind, ExtraSuite>();

// What the host can ask of any plug-in of a kind without knowing a repo.
const selfChecks: { [K in PluginKind]?: SelfCheck<K>[] } = {
  reader: [
    // The same bytes must give the same rows. A reader may also refuse empty files, both times.
    ['read-repeatable', async (session) => {
      const files = Object.fromEntries((session.manifest.reads ?? []).map((name) => [name, '']));
      const answers: unknown[] = [];
      for (let turn = 0; turn < 2; turn += 1) {
        answers.push(await session.read({ files }).catch((error: unknown) => {
          if (!refusedByPlugin(error)) throw error;
          return { refused: 'rpcCode' in error ? error.rpcCode : undefined };
        }));
      }
      if (!isDeepStrictEqual(answers[0], answers[1])) {
        throw new DiscoveryError('PLUGIN_RESPONSE', 'Two reads of the same files gave different replies.');
      }
    }],
  ],
};

const generic: SelfCheck<PluginKind>[] = [
  ['unknown-method', async (session) => {
    const answer = await session.call('sbx/unknown', {}, { validate: (_value): _value is unknown => true, probe: true }).then(() => null, (error: unknown) => error);
    if (!refusedByPlugin(answer)) {
      throw answer ?? new DiscoveryError('PLUGIN_PROTOCOL', 'An unknown method must be answered with an error.');
    }
  }],
];

// Opens the plug-in for one piece of work and always closes it.
async function using<K extends PluginKind, T>(provider: PluginProvider<K>, effect: (session: Session<K>) => T | Promise<T>): Promise<T> {
  const session = await provider.open();
  try {
    return await effect(session);
  } finally {
    await session.close();
  }
}

/**
 * The conformance checks of each port, as `plugin test` runs them on a plug-in. Each returns the
 * check results and says in `skipped` which parts of the port's full suite it could not run.
 * The checks themselves live in src/conformance/, where the test suite uses them too.
 */
const portSuites: { [K in PluginKind]: (provider: PluginProvider<K>) => Promise<PortReport> } = {
  async reader(provider) {
    const skipped = ['Sample trees, malformed input and paths that leave the tree: the core opens the files for a reader, and a ' +
      'plug-in ships no sample trees.'];
    const checks = await using(provider, async (session) => {
      const files = Object.fromEntries((session.manifest.reads ?? []).map((name) => [name, '']));
      const reply = await session.read({ files }).catch((error: unknown) => {
        if (!refusedByPlugin(error)) throw error;
      });
      if (!reply) {
        skipped.push('Row checks: the reader refuses empty files.');
        return [];
      }
      return [await runCheck('conformance/rows', () => {
        const result = { workloads: inventoryRows(reply, files, provider.type), storage: [] };
        checkRows(result);
        checkLocations(result, files);
      })];
    });
    return { checks, skipped };
  },
  async 'recipe-pack'(provider) {
    const pack = packProvider(provider);
    const suite = recipeChecks(provider.type, {
      provider: { ...pack, type: packSource }, load: (root) => loadRecipes(root, { packs: [{ ...pack, type: provider.type }] }),
    });
    return { checks: await runSuite(suite), skipped: [] };
  },
  async runtime(provider) {
    const { capabilities } = await readManifest(provider.installed.directory);
    const suite = pluginRuntimeChecks(provider.type, {
      open: () => openPluginRuntime(provider, capabilities ?? []),
      offers: (method) => using(provider, (session) => session.offers(method)),
    });
    return {
      checks: await runSuite(suite),
      skipped: ['The workload lifecycle, crash recovery and loopback connections: they need an image on a real engine. ' +
        'Run runtimeConformance from test/conformance/runtime.ts against the engine.'],
    };
  },
  async seeder(provider) {
    const checks = await using(provider, (session) => runSuite(pluginSeederChecks(provider.type, {
      maxArgumentBytes: maxStatement,
      build: async (op, params) => {
        const reply = await session.seed({ op, phase: 'build', ...params });
        if (!('argv' in reply)) throw new DiscoveryError('PLUGIN_RESPONSE', 'A build reply must supply argv.');
        return reply.argv;
      },
      parse: (op, params, output) => session.seed({ op, phase: 'parse', ...params, output }),
    })));
    return {
      checks,
      skipped: ['Table order, row limits, the report and cancellation: the core runs these steps itself for every seeder.',
        'Scripted database answers: they need a dialect fixture. See seederConformance in test/conformance/seeder.ts.'],
    };
  },
  async evidence(provider) {
    // The suite starts a real guarded listener, so the plug-in is asked about this machine.
    const source = pluginEvidence(provider, { callMs: 8_000 });
    try {
      return { checks: await runSuite(evidenceChecks(provider.type, { source, platform: process.platform })), skipped: [] };
    } finally {
      await source.close();
    }
  },
  async check(provider) {
    const checks = await using(provider, async (session) => [
      await runCheck('conformance/repeatable', async () => {
        const sample = { id: 'sample', status: 200, body: '' };
        assert.deepEqual(await session.check(sample), await session.check(sample), 'the same response gets the same answer');
      }),
      await runCheck('conformance/largest-body',
        () => session.check({ id: 'sample', status: 200, body: 'x'.repeat(runnerLimits.bodyBytes) })),
    ]);
    return { checks, skipped: ['The request, its timeout and the identity of the target: the core makes every request itself.'] };
  },
  async image(provider) {
    const absent = { reference: 'conformance.invalid/absent:none', settings: {} };
    const refused = (answer: Promise<unknown>) => answer.then(() => {
      throw new DiscoveryError('PLUGIN_RESPONSE', 'An image that cannot exist must be refused, never given an ID.');
    }, (error: unknown) => {
      if (!refusedByPlugin(error)) throw error;
    });
    const checks = await using(provider, async (session) => {
      const declared = session.manifest.capabilities ?? [];
      return [
        await runCheck('conformance/capabilities', () => {
          assert.equal(session.offers('build'), declared.includes('build'),
            'the build method is offered exactly when the manifest lists build');
        }),
        // No settings and no such image: the source has nothing to find, pull or build.
        await runCheck('conformance/absent', () => refused(session.resolve(absent))),
        ...(session.offers('build') ? [await runCheck('conformance/unconfigured-build', () => refused(session.build({
          ...absent, context: { directory: provider.installed.directory + '/absent', sha256: '0'.repeat(64), files: 0, bytes: 0 },
        })))] : []),
      ];
    });
    return {
      checks,
      skipped: ['The image ID: the core looks up every ID a source returns on the engine of the run and refuses one the engine ' +
        'does not hold.',
        'A real pull or build: it needs network access, an engine and an approved row in a grant.'],
    };
  },
};

/**
 * Starts an installed plug-in, runs the checks that need no repo and then the conformance checks
 * of its port. A plug-in that passes them all is recorded as passed for its directory hash and
 * the suite version. Only then can a plan, a recipe or a binding select it. Used by `plugin test`.
 */
export async function testPlugin(storePath: string | undefined, name: string, options?: Options): Promise<PluginReport> {
  return testInstalled(storePath, name, await installedPlugin(storePath, name), options);
}
async function testInstalled<K extends PluginKind>(storePath: string | undefined, name: string,
  plugin: Installation & { kind: K }, options?: Options): Promise<PluginReport> {
  const { kind, version, sha256 } = plugin;
  const provider = pluginProvider<K>(plugin, options);
  const checks: Check[] = [];
  const skipped: string[] = [];
  const record = async (id: string, effect: () => unknown) => {
    try {
      await effect();
      checks.push({ id, status: 'passed' });
      return true;
    } catch (error) {
      if (!(error instanceof DiscoveryError) || typeof error.code !== 'string') throw error;
      checks.push({ id, status: 'failed', code: error.code, message: error.message });
      return false;
    }
  };
  let initialized: Session<K> | undefined;
  // Covers the directory hash, the start, the protocol version and the methods of the port.
  if (await record('initialize', async () => { initialized = await provider.open(); })) {
    const session = initialized;
    assert.ok(session);
    let suite: Check[] = [];
    try {
      for (const [id, check] of [...generic, ...selfChecks[kind] ?? []]) await record(id, () => check(session));
      const extra = conformanceSuites.get(kind);
      if (extra) suite = await extra(session, plugin);
    } finally {
      // A plug-in that failed a check above may already have been killed, so only a healthy one is judged here.
      const healthy = checks.every(({ status }) => status === 'passed');
      const { clean } = await session.close();
      if (healthy) {
        await record('shutdown', () => {
          if (!clean) throw new DiscoveryError('PLUGIN_TIMEOUT', 'The plug-in did not exit after shutdown and was killed.');
        });
      }
    }
    // The port's checks start the plug-in again, the way the port itself would.
    if (checks.every(({ status }) => status === 'passed')) {
      try {
        const port = await portSuites[kind](provider);
        checks.push(...port.checks);
        skipped.push(...port.skipped);
      } catch (error) {
        if (!(error instanceof DiscoveryError) || typeof error.code !== 'string') throw error;
        checks.push({ id: 'conformance', status: 'failed', code: error.code, message: error.message });
      }
    }
    checks.push(...suite);
  }
  const selectable = checks.length > 0 && checks.every(({ status }) => status !== 'failed');
  if (selectable) await recordConformance(storePath, plugin);
  return {
    version: storeVersion, name, kind, pluginVersion: version, sha256, checks, conformance: 'ran', suite: suiteVersion, skipped,
    selectable,
  };
}
