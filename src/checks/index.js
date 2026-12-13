import { createRegistry } from '../providers/registry.ts';
import { httpAssertion } from '../run/checks.js';
import { problem } from '../run/probes.js';
import { references } from '../run/values.js';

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
 * @typedef {object} CheckHost What the stage hands a runner for one check.
 * @property {object} values The run's values: `value`, `argv` and `environment`.
 * @property {Map<string, object>} workloads
 * @property {{id: string, generation: string}} run
 * @property {AbortSignal} signal Aborts at the check's deadline or when the batch is cancelled.
 * @property {number} timeoutMs The check's time limit.
 * @property {(reference: object) => object | Promise<object>} target The listener or endpoint a reference names.
 * @property {(id: string) => Promise<object | undefined>} endpoint The owned endpoint of a native workload.
 * @property {(workload: object, argv: string[]) => Promise<object>} start Starts a guarded process with the
 *   workload's environment and nothing else.
 * @property {(child: object) => Promise<{code: number} | undefined>} wait The exit, or nothing at the deadline.
 *
 * @typedef {object} CheckResult A passed check has no `code`.
 * @property {string} [code] Why the check failed, such as 'CHECK_STATUS'.
 * @property {number} [exitCode]
 * @property {number} [actualStatus]
 * @property {number} [expectedStatus]
 *
 * @typedef {object} CheckRunner
 * @property {string} type Such as 'http'.
 * @property {(check: object, host: CheckHost) => Promise<CheckResult>} run A thrown error fails the check. The
 *   stage keeps only its code.
 */
/** @type {import('../providers/registry.ts').Registry<CheckRunner>} */
export const checkRunners = createRegistry('check runner', ['run']);

/** The kind of a compiled check: 'command' or 'http'. */
export const checkType = (check) => (check.argv ? 'command' : 'http');

/** The runner type of a compiled check. An HTTP check may name an installed check plug-in. */
export const runnerType = (check) => check.runner ?? checkType(check);

checkRunners.register({
  type: 'http',
  run: (check, { values, target, signal, run }) => httpAssertion(check, values, target, signal, run),
});

checkRunners.register({
  type: 'command',
  async run(check, { values, workloads, endpoint, start, wait }) {
    const direct = new Set([...check.argv, ...Object.values(check.environment)].flatMap(references)
      .filter(({ phase, target }) => phase === 'hostEndpoint' && workloads.get(target)?.run === 'native')
      .map(({ target }) => target));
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
export const runCheck = (check, host, registry = checkRunners) => registry.get(runnerType(check)).run(check, host);
