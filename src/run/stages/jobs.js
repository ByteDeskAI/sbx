import { setTimeout as delay } from 'node:timers/promises';
import { seedDatabase } from '../../seed/index.js';
import { RunError } from '../errors.ts';
import { problem } from '../probes.js';
import { startProcess, waitCommand } from './commands.js';
import { timeout } from './context.js';

export async function runJob(ctx, workload, current, settings = {}) {
  const { jobs, run, options, seeds, live, plan, plugins, engine, signal, redact, values, jobStates, clock } = ctx;
  const job = jobs.get(workload.id);
  const event = job?.seed ? 'seed' : 'job';
  let result;
  let failure;
  run.emit(event, { job: workload.id, phase: 'start' });
  if (job?.seed) {
    const report = { seed: options.seed ?? job.seed.seed, tables: [] };
    seeds.set(workload.id, report);
    try {
      const database = live.get(job.seed.database);
      if (!database?.id) throw problem('RESOURCE_MISSING', workload.id);
      await seedDatabase(job.seed.seeder, job.seed, report, async (argv, command) => {
        // Only the ownership check takes a turn in the journal's queue. The command runs outside it,
        // so a long statement does not hold up requests that also need the queue.
        const owned = await run.inspectResource('container', database.id, (expected, observed) => {
          if (!observed.running) throw problem('WORKLOAD_EXITED', job.seed.database);
          return expected;
        });
        if (!owned) throw problem('RESOURCE_MISSING', job.seed.database);
        return engine.exec(database.id, owned, argv, command);
      }, signal, job.timeoutMs, plugins);
      result = { code: 0 };
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof RunError)) throw error;
      failure = error;
    } finally {
      for (const table of report.tables) {
        table.schema = redact(table.schema);
        table.table = redact(table.table);
        if (table.constraint) table.constraint = redact(table.constraint);
      }
    }
  } else if (workload.run === 'container') {
    result = await waitContainer(ctx, workload, current);
  } else {
    const child = await startProcess(ctx, workload, 'native', values.argv(workload.argvData, workload), settings, signal);
    result = await waitCommand(ctx, child, timeout(job?.timeoutMs, 30_000), signal);
  }
  const code = failure?.code ?? (result?.code === 0 ? null : result ? 'JOB_FAILED' : 'JOB_TIMEOUT');
  jobStates.set(workload.id, {
    status: !code ? 'succeeded' : job?.onFailure === 'warn' ? 'warned' : 'failed',
    exitCode: result?.code, at: clock(), ...(code && { reason: code }),
  });
  // A seed event counts tables by outcome. Names and rows stay in the run summary.
  run.emit(event, { job: workload.id, phase: 'finish', status: jobStates.get(workload.id).status, exitCode: result?.code, code,
    ...(job?.seed && { tables: Object.fromEntries([...Map.groupBy(seeds.get(workload.id).tables, ({ status }) => status)]
      .map(([status, tables]) => [status, tables.length])) }) });
  if (code && job?.onFailure !== 'warn') throw failure ?? problem(code, workload.id, result?.code);
  return !code;
}

export async function waitContainer(ctx, workload, current) {
  const { signal, run, engine } = ctx;
  const deadline = Date.now() + 30_000;
  do {
    signal.throwIfAborted();
    const state = await run.inspectResource('container', current.id, (expected) => engine.state(current.id, expected));
    if (!state) throw problem('RESOURCE_MISSING', workload.id);
    if (!state.running) return { code: state.exitCode };
    await delay(100, undefined, { signal });
  } while (Date.now() < deadline);
  return null;
}
