import { randomBytes } from 'node:crypto';
import { createRegistry } from '../providers/registry.ts';

/**
 * The secret port. A secret source makes the test values of one run: generated environment values
 * and test logins. They are test data, never real credentials.
 *
 * Rules every source keeps, with the core:
 * - Values exist only at run time. A plan and a grant hold the request, such as an ID, a byte count
 *   and an encoding, and never a value.
 * - Values reach only the workloads and checks whose configuration names them.
 * - Values never appear in a report, the journal or an event. The journal keeps a digest in place
 *   of a workload's environment.
 * - A login password is cut from every captured log. Only `logins` shows a test login, from a
 *   private file that cleanup removes.
 * - One opened source belongs to one run. The same generated ID gives the same value for the whole
 *   run, and two IDs give unrelated values.
 * - Take entropy only from `random`. The same entropy then gives the same values, which is how the
 *   conformance suite checks a source.
 *
 * @typedef {object} GeneratedSpec From the plan's `environment[].value` with kind `generated`.
 * @property {string} id
 * @property {number} bytes Bytes of entropy.
 * @property {'hex' | 'base64url'} encoding
 *
 * @typedef {object} RunSecrets
 * @property {(spec: GeneratedSpec) => string} value
 * @property {(name: string) => {username: string, email: string, password: string}} login One test login
 *   from the plan's `identities`. The core asks once for each name.
 *
 * @typedef {object} SecretSource
 * @property {string} type Such as 'generated'.
 * @property {(options?: {random?: (bytes: number) => Buffer}) => RunSecrets} open
 */
export const secretSources = createRegistry('secret source', ['open']);

// Today's behavior: new random values for every run. Nothing is kept between runs.
secretSources.register({
  type: 'generated',
  open({ random = randomBytes } = {}) {
    const made = new Map();
    return {
      value({ id, bytes, encoding }) {
        if (!made.has(id)) made.set(id, random(bytes).toString(encoding));
        return made.get(id);
      },
      login: (name) => ({ username: name, email: name + '@example.test', password: random(24).toString('base64url') }),
    };
  },
});

/** The source every run uses. Settings cannot bind this port yet. */
export const secretSource = () => secretSources.get('generated');
