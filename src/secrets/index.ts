import type { Generate } from '../plan/overlay.ts';
import { randomBytes } from 'node:crypto';
import { createRegistry, type Registry } from '../providers/registry.ts';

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
 */
export interface Login { username: string; email: string; password: string }
export interface RunSecrets { value(spec: Generate): string; login(name: string): Login }
interface Entropy { random?(bytes: number): Buffer }
export interface SecretSource { type: string; open(options?: Entropy): RunSecrets }
export const secretSources: Registry<SecretSource> = createRegistry<SecretSource>('secret source', ['open']);

// Today's behavior: new random values for every run. Nothing is kept between runs.
secretSources.register({
  type: 'generated',
  open({ random = randomBytes } = {}) {
    const made = new Map<string, string>();
    return {
      value({ id, bytes, encoding }) {
        const existing = made.get(id);
        if (existing !== undefined) return existing;
        const value = random(bytes).toString(encoding);
        made.set(id, value);
        return value;
      },
      login: (name) => ({ username: name, email: name + '@example.test', password: random(24).toString('base64url') }),
    };
  },
});

/** The source every run uses. Settings cannot bind this port yet. */
export const secretSource = (): SecretSource => secretSources.get('generated');
