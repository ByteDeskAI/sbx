import { DiscoveryError } from '../errors.ts';

/**
 * Collects a conformance suite without running it. `build` receives `describe`, `it`, `before` and
 * `after`, shaped like the ones in `node:test`, and declares the suite with them. The result is
 * plain data: `test/conformance/` registers it with `node:test`, and `plugin test` runs it with
 * `runSuite`. Both use the same checks.
 */
export function declare(build) {
  const suite = { name: '', options: {}, before: [], after: [], checks: [] };
  const args = (options, run) => (typeof options === 'function' ? [{}, options] : [options ?? {}, run]);
  build({
    describe(name, options, body) {
      const [given, run] = args(options, body);
      Object.assign(suite, { name, options: given });
      run();
    },
    it(title, options, run) {
      const [given, check] = args(options, run);
      suite.checks.push({ title, options: given, run: check });
    },
    before: (hook) => suite.before.push(hook),
    after: (hook) => suite.after.push(hook),
  });
  return suite;
}

const slug = (title) => title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 64);
const skipped = Symbol('skipped');

/**
 * Runs a declared suite and returns one result per check: `{ id, status, code?, message? }`, where
 * status is 'passed', 'failed' or 'skipped'. A skipped check says why in `message`.
 */
export async function runSuite(suite, { prefix = 'conformance/' } = {}) {
  const results = [];
  const record = (title, status, error) => results.push({
    id: prefix + slug(title), status,
    ...(typeof error?.code === 'string' && { code: error.code }), ...(error && { message: String(error.message).slice(0, 300) }),
  });
  if (suite.options.skip) {
    for (const { title } of suite.checks) record(title, 'skipped', { message: suite.options.skip });
    return results;
  }
  let ready = true;
  try {
    for (const hook of suite.before) await hook();
  } catch (error) {
    ready = false;
    record('setup', 'failed', error);
  }
  for (const { title, options, run } of ready ? suite.checks : []) {
    if (options.skip) {
      record(title, 'skipped', { message: options.skip });
      continue;
    }
    const cleanups = [];
    const t = {
      after: (cleanup) => cleanups.push(cleanup),
      skip: (reason) => { throw Object.assign(new Error(reason), { [skipped]: true }); },
    };
    try {
      await run(t);
      record(title, 'passed');
    } catch (error) {
      record(title, error?.[skipped] ? 'skipped' : 'failed', error);
    }
    for (const cleanup of cleanups.toReversed()) await Promise.resolve().then(cleanup).catch(() => {});
  }
  for (const hook of suite.after) {
    await Promise.resolve().then(hook).catch((error) => record('teardown', 'failed', error));
  }
  return results;
}

/** Runs one named check outside a suite, with the same result shape. */
export async function runCheck(id, effect) {
  try {
    await effect();
    return { id, status: 'passed' };
  } catch (error) {
    if (!(error instanceof DiscoveryError) && error?.name !== 'AssertionError' && !error?.code) throw error;
    const code = typeof error.code === 'string' && { code: error.code };
    return { id, status: 'failed', ...code, message: String(error.message).slice(0, 300) };
  }
}
