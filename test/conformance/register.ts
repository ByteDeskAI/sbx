import type { Suite } from '../../src/conformance/harness.ts';
import { after, before, describe, it } from 'node:test';

/** Registers a suite declared in src/conformance/ as `node:test` tests, one test per check. */
export function register({ name, options, before: setup, after: teardown, checks }: Suite): void {
  void describe(name, options, () => {
    for (const hook of setup) before(hook);
    for (const hook of teardown) after(hook);
    for (const { title, options: given, run } of checks) void it(title, given, run);
  });
}
