import type { Check, CheckHost, CheckResult, CheckRunner } from './contracts.ts';
import type { Catalog } from '../providers/registry.ts';
import { createRegistry } from '../providers/registry.ts';
import { httpAssertion } from '../run/checks.ts';
import { problem } from '../run/probes.ts';
import { checkReferences as refs } from './references.ts';

/**
 * The check port. A check runner judges one declared check against a live run. The checks stage
 * picks the runner by the check's type and keeps the approval test, the deadline and the report.
 *
 * Rules every runner keeps:
 * - Bounded. Stop when `host.signal` aborts, and read at most a fixed number of bytes.
 * - Answer pass or fail with a code, and at most the status or exit code. Never a response body,
 *   output, URL, argument or environment value.
 * - Reach the run only through `host`. Send a credential only where the check declares it: a
 *   command check gets the environment it lists, and an HTTP check sends none.
 * - Fail closed. A target that is not proven to belong to this run fails the check.
 *
 */
export const checkRunners = createRegistry<CheckRunner>('check runner', ['run']);

/** The kind of a compiled check: 'command' or 'http'. */
export const checkType = (check: Check): 'command' | 'http' => ('argv' in check && check.argv ? 'command' : 'http');

/** The runner type of a compiled check. An HTTP check may name an installed check plug-in. */
export const runnerType = (check: Check): string => check.runner ?? checkType(check);

checkRunners.register({
  type: 'http',
  async run(check, { values, target, signal, run }) {
    if (!check.url) throw problem('CHECK_UNAVAILABLE', check.id);
    return httpAssertion({...check, url: check.url}, values, target, signal, run);
  },
});

checkRunners.register({
  type: 'command',
  async run(check, { values, workloads, endpoint, start, wait }) {
    if (!check.argv) throw problem('CHECK_UNAVAILABLE', check.id);
    const direct = new Set([...check.argv, ...Object.values(check.environment)].flatMap(refs)
      .flatMap(({ phase, target }) => phase === 'hostEndpoint' && target && workloads.get(target)?.run === 'native' ? [target] : []));
    for (const id of direct) {
      // No endpoint means the workload is gone or not ready; a lost one throws its own code.
      if (!await endpoint(id)) throw problem('CHECK_UNAVAILABLE', id);
    }
    const workload = { id: check.id, location: check.location, cwd: '.',
      environment: Object.entries(check.environment).map(([key, value]) => ({ key, value, location: check.location })) };
    const exit = await wait(await start(workload, values.argv(check.argv, workload)));
    return exit?.code === 0 ? { exitCode: 0 }
      : exit ? { code: 'CHECK_EXIT', exitCode: exit.code } : { code: 'CHECK_TIMEOUT' };
  },
});

/** Runs one check with its runner. `registry` holds the built-in runners and the installed check plug-ins. */
export const runCheck = (check: Check, host: CheckHost, registry: Catalog<CheckRunner> = checkRunners): Promise<CheckResult> =>
  registry.get(runnerType(check)).run(check, host);
