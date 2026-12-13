import type { Column, Table, Report, Seeder, Settings } from '../seed/contracts.ts';
import type { Execute, ExecutionOutput } from '../seed/client.ts';
import type { Seed, SeedReply } from '../plugins/methods.ts';
interface Statement { kind: Seed['op']; text: string }
interface Call extends Statement { argv: string[]; command: Parameters<Execute>[1]; table: string | undefined }
interface Outcome { status: string; rows?: number; detail?: string; sqlstate?: string; constraint?: string }
type OutcomeRow = [string, string, string | number | undefined];
interface ScriptOptions {
  model?: Table[];
  filled?: string[];
  keys?: Record<string, string[][]>;
  insert?: Record<string, Outcome>;
  hook?(call: Call): void | Promise<void>;
}
interface SeedOptions { seed?: number; signal?: AbortSignal; timeoutMs?: number; settings?: Partial<Settings> }
export interface Dialect {
  settings: Partial<Settings>;
  statement(argv: string[]): Statement;
  table(item: Table, index: number): Table;
  mentions(text: string, item: Table): boolean;
  answer(kind: string, value: Table[] | boolean | string[][] | Outcome): ExecutionOutput;
  unwrap(text: string): string;
  identifier(name: string): string;
  literal(value: string): string;
}
interface Options { seeder: Seeder; dialect: Dialect; skip?: boolean | string }
type ParametersForSeed = Pick<Seed, 'settings'>;
interface PluginOptions {
  maxArgumentBytes: number;
  build(op: 'catalog', params: ParametersForSeed): Promise<string[]>;
  parse(op: 'catalog', params: ParametersForSeed, output: ExecutionOutput): Promise<SeedReply>;
}
import type { Harness, Suite } from './harness.ts';
import assert from 'node:assert/strict';
import { createRegistry } from '../providers/registry.ts';
import { columnTypes } from '../seed/generate.ts';
import { seedWith } from '../seed/steps.ts';
import { declare } from './harness.ts';
import { withTripwires } from './tripwires.ts';

/** Every method of the seeder contract in src/seed/index.ts. */
export const seederMethods = Object.freeze(['connect', 'catalog', 'hasRows', 'keys', 'insert', 'readable', 'excluded'] as const);

const rows = 3;
const canary = 'private-row-4815';
const hostile = 'é"hi\'\\\n\\! inert $$ $seed$; DROP TABLE x; --';
const reportKeys = ['schema', 'table', 'status', 'reason', 'rows', 'sqlstate', 'constraint'];

const column = (name: string, type = 'int4', fields?: Partial<Column>): Column => ({ name, type, notNull: true, ...fields });
const table = (name: string, columns: [Column, ...Column[]], fields?: Partial<Table>): Table =>
  ({ schema: 'public', name, columns, unique: [{ columns: [columns[0].name] }], foreignKeys: [], ...fields });
const fk = (columns: string[], target: string, references: string[]) => ({ columns, schema: 'public', table: target, references, match: 'simple' });

// One schema for every dialect: a foreign key, a nullable cycle, an unknown type and a table with rows.
const shared = () => [
  table('threads', [column('id'), column('knot', 'int4', { notNull: false })], { foreignKeys: [fk(['knot'], 'knots', ['id'])] }),
  table('people', [column('id'), column('team', 'text')], { foreignKeys: [fk(['team'], 'teams', ['label'])] }),
  table('relics', [column('id'), column('shape', 'shape-of-no-known-type')]),
  table('teams', [column('label', 'text')]),
  table('knots', [column('id'), column('thread', 'int4', { notNull: false })], { foreignKeys: [fk(['thread'], 'threads', ['id'])] }),
  table('filled', [column('id')]),
];

/**
 * Declares the seeder port's conformance tests for one dialect.
 *
 * @param {string} name Shown in test names.
 * @param {object} options
 * @param {object} options.seeder The seeder, as registered in src/seed/index.ts.
 * @param {object} options.dialect Canned answers for a scripted `execute`:
 * - `settings`: what `connect` needs, such as the login and database names.
 * - `statement(argv)`: `{ kind, text }` for one command. `kind` is 'catalog', 'hasRows', 'keys' or
 *   'insert'. `text` is the argv element that holds the statement.
 * - `table(neutral, index)`: the catalog row for a neutral table, with the dialect's own fields.
 * - `mentions(text, table)`: whether a statement addresses that table.
 * - `answer(kind, value)`: the command result the database's client prints for a neutral answer.
 *   `kind` is also 'refused' (`{ sqlstate, constraint, detail }`) and 'error' (`{ sqlstate, detail }`).
 * - `unwrap(text)`: the innermost statement, with any nesting the dialect adds removed.
 * - `identifier(name)` and `literal(value)`: the quoting the dialect must apply.
 */
export const seederChecks = (name: string, options: Options): Suite => declare((api) => seederSuite(api, name, options));

function seederSuite({ describe, it }: Harness, name: string, { seeder, dialect, skip = false }: Options) {
  // Answers every command from a neutral model, and records what was asked.
  function script({ model = shared(), filled = ['filled'], keys = { teams: [[canary]] }, insert = {}, hook }: ScriptOptions = {}) {
    const catalog = model.map((item, index) => dialect.table(item, index));
    const calls: Call[] = [];
    const execute: Execute = async (argv, command) => {
      const { kind, text } = dialect.statement(argv);
      const target = kind === 'catalog' ? undefined : catalog.find((item) => dialect.mentions(text, item));
      const call = { kind, text, argv, command, table: target?.name };
      calls.push(call);
      await hook?.(call);
      if (kind === 'catalog') return dialect.answer('catalog', catalog);
      assert.ok(target, `the ${kind} statement names a catalog table`);
      if (kind === 'hasRows') return dialect.answer('hasRows', filled.includes(target.name));
      if (kind === 'keys') return dialect.answer('keys', keys[target.name] ?? []);
      const outcome = insert[target.name] ?? { status: 'seeded', rows };
      return dialect.answer(['refused', 'error'].includes(outcome.status) ? outcome.status : 'insert', outcome);
    };
    return { calls, execute, inserts: () => calls.filter(({ kind }) => kind === 'insert') };
  }

  async function seed(scripted: ReturnType<typeof script>, { seed: number = 7, signal = AbortSignal.timeout(20_000), timeoutMs, settings }: SeedOptions = {}) {
    const report: Report = { seed: number, tables: [] };
    const job = { ...dialect.settings, schemas: ['public'], rows, tables: {}, ...settings };
    const failure = await seedWith(seeder, job, report, scripted.execute, signal, timeoutMs)
      .then(() => undefined, (error: unknown) => {
        assert.ok(error instanceof Error);
        return error;
      });
    return { report, failure };
  }

  const outcomes = (report: Report) => report.tables.map<OutcomeRow>(({ table: item, status, reason, rows: count }) => [item, status, reason ?? count]);

  describe(`seeder conformance: ${name}`, { skip }, () => {
    it('implements every contract method', () => {
      assert.match(seeder.type, /^[a-z][a-z0-9-]{0,31}$/);
      assert.ok(typeof seeder.label === 'string' && seeder.label.length > 0);
      createRegistry<Seeder>('seeder', seederMethods).register(seeder);
      for (const item of shared().map(dialect.table)) {
        assert.equal(typeof seeder.readable(item), 'boolean');
        assert.equal(seeder.excluded(item), undefined, 'an ordinary table is not excluded');
      }
    });

    it('fills the shared schema in foreign-key order, with the same rows for the same seed', async () => {
      const first = script();
      const { report, failure } = await seed(first);
      assert.ifError(failure);
      assert.deepEqual(outcomes(report), [
        ['filled', 'skipped', 'SEED_NOT_EMPTY'], ['knots', 'seeded', rows], ['people', 'seeded', rows],
        ['relics', 'skipped', 'SEED_TYPE_UNSUPPORTED'], ['teams', 'seeded', rows], ['threads', 'seeded', rows],
      ]);
      assert.deepEqual(first.inserts().map((call) => call.table), ['teams', 'people', 'knots', 'threads']);
      assert.deepEqual(first.calls[0]?.kind, 'catalog');
      // A catalog column type is one of the neutral names, or the column is reported as unsupported.
      for (const item of shared()) {
        const known = item.columns.every(({ type }) => columnTypes.includes(type));
        assert.equal(known, item.name !== 'relics');
      }

      const again = script();
      await seed(again);
      assert.deepEqual(again.inserts().map(({ text }) => text), first.inserts().map(({ text }) => text));
      const other = script();
      await seed(other, { seed: 8 });
      assert.notDeepEqual(other.inserts().map(({ text }) => text), first.inserts().map(({ text }) => text));
    });

    it('reaches the database only through the execute it is given', async () => {
      const scripted = script();
      let result: Awaited<ReturnType<typeof seed>> | undefined;
      const touched = await withTripwires(async () => { result = await seed(scripted); });
      assert.deepEqual(touched, []);
      assert.ok(result);
      assert.ifError(result.failure);
      assert.ok(scripted.inserts().length > 0);
      for (const { argv, command } of scripted.calls) {
        // An argv list, never a shell line: each statement is one element.
        assert.ok(Array.isArray(argv) && argv.every((arg) => typeof arg === 'string' && !arg.includes('\0')));
        assert.ok(command.signal instanceof AbortSignal);
        assert.ok(Number.isInteger(command.timeoutMs) && command.timeoutMs > 0);
      }
    });

    it('writes only empty tables', async () => {
      // One table already has rows. Another gains rows between the check and the write.
      const scripted = script({ filled: ['filled', 'teams'], insert: { knots: { status: 'existing' } } });
      const { report, failure } = await seed(scripted);
      assert.ifError(failure);
      const byTable = Object.fromEntries(outcomes(report).map(([item, ...rest]) => [item, rest]));
      for (const item of ['filled', 'teams', 'knots']) assert.deepEqual(byTable[item], ['skipped', 'SEED_NOT_EMPTY']);
      assert.ok(!scripted.inserts().some((call) => ['filled', 'teams'].includes(call.table ?? '')));
      assert.ok(scripted.calls.some((call) => call.kind === 'hasRows' && call.table === 'filled'));
    });

    it('never puts a row value in a report or an error', async () => {
      const scripted = script({ insert: {
        people: { status: 'refused', sqlstate: '23514', constraint: 'people_guard', detail: canary },
        knots: { status: 'error', sqlstate: '23505', detail: canary },
      } });
      const { report, failure } = await seed(scripted);
      assert.ifError(failure);
      assert.ok(scripted.inserts().some(({ text }) => text.includes(canary)), 'the value did reach the database');
      const byTable = Object.fromEntries(report.tables.map((entry) => [entry.table, entry]));
      for (const [item, state] of [['people', '23514'], ['knots', '23505']] as const) {
        assert.ok(byTable[item]);
        const { status, reason, sqlstate } = byTable[item];
        assert.deepEqual([status, reason, sqlstate], ['skipped', 'SEED_REFUSED', state]);
      }
      const values = new Set(scripted.inserts().flatMap(({ text }) => dialect.unwrap(text).match(/[A-Za-z0-9-]{12,}/g) ?? []));
      for (const entry of report.tables) {
        assert.deepEqual(Object.keys(entry).filter((key) => !reportKeys.includes(key)), []);
        for (const [key, value] of Object.entries(entry)) {
          assert.ok(key === 'rows' ? Number.isInteger(value) : typeof value === 'string', `${key} is a count or a name`);
          if (!['schema', 'table', 'constraint'].includes(key)) assert.ok(!values.has(String(value)), `${key} holds no row value`);
        }
      }
      assert.ok(!JSON.stringify(report).includes(canary));

      // The dialect's own error for a refused statement carries the database's code and no detail.
      const direct = script({ insert: { teams: { status: 'error', sqlstate: '23505', detail: canary } } });
      const settings = { rows, tables: {}, ...dialect.settings, schemas: ['public'] };
      const query = seeder.connect(settings, direct.execute, AbortSignal.timeout(20_000));
      const teams = (await seeder.catalog(query, settings)).find((item) => item.name === 'teams');
      assert.ok(teams);
      const error: unknown = await seeder.insert(query, teams, [{ label: canary }])
        .then(() => assert.fail('The insert must fail.'), (failure: unknown) => failure);
      assert.ok(error instanceof Error && 'code' in error && typeof error.code === 'string');
      assert.match(error.code, /^[A-Z][A-Z0-9_]+$/);
      assert.ok(!JSON.stringify([error.message, { ...error }]).includes(canary));

      // A table with an explicit row count makes the job fail. The failure names no value either.
      const strict = script({ insert: { people: { status: 'error', sqlstate: '23505', detail: canary } } });
      const failed = await seed(strict, { settings: { tables: { 'public.people': { rows: 2 } } } });
      assert.ok(failed.failure && 'code' in failed.failure);
      assert.equal(failed.failure.code, 'SEED_TABLE_FAILED');
      assert.ok(!JSON.stringify([failed.report, failed.failure.message, { ...failed.failure }]).includes(canary));
    });

    it('stops when cancelled and when the deadline passes', async () => {
      const before = script();
      const cancelled = await seed(before, { signal: AbortSignal.abort(new Error('stop')) });
      assert.ok(cancelled.failure, 'a cancelled job fails');
      assert.deepEqual(before.inserts(), []);

      const controller = new AbortController();
      const during = script({ hook: ({ kind, table: item }) => {
        if (kind === 'hasRows' && item === 'people') controller.abort(new Error('stop'));
      } });
      const stopped = await seed(during, { signal: controller.signal });
      assert.equal(stopped.failure?.message, 'stop');
      assert.equal(during.calls.at(-1)?.table, 'people', 'no command follows the cancellation');
      assert.ok(during.calls.at(-1)?.command.signal.aborted, 'the running command is told to stop');
      // Work done before the cancellation is reported. The rest is reported as interrupted, never as seeded.
      assert.deepEqual(outcomes(stopped.report).filter(([, status]) => status === 'seeded'), [['teams', 'seeded', rows]]);
      assert.ok(outcomes(stopped.report).filter(([item]) => !['teams', 'filled', 'relics'].includes(item))
        .every(([, status, reason]) => status === 'skipped' && reason === 'SEED_INTERRUPTED'));

      const budgets: number[] = [];
      const slow = script({ hook: ({ kind, command }) => {
        budgets.push(command.timeoutMs);
        if (kind === 'catalog') return undefined;
        return new Promise<void>((_, reject) => command.signal.addEventListener('abort', () => reject(command.signal.reason)));
      } });
      const started = performance.now();
      const late = await seed(slow, { timeoutMs: 300 });
      assert.ok(late.failure && 'code' in late.failure);
      assert.equal(late.failure.code, 'JOB_TIMEOUT');
      assert.ok(performance.now() - started < 10_000);
      assert.ok(budgets.every((budget) => budget <= 300), 'each command gets no more than the time left');
      assert.deepEqual(slow.inserts(), []);
    });

    it('quotes hostile identifiers and values', async () => {
      const model = [
        table(hostile, [column(hostile, 'text')], { schema: hostile }),
        table('child', [column('id'), column('ref', 'text')],
          { foreignKeys: [{ columns: ['ref'], schema: hostile, table: hostile, references: [hostile], match: 'simple' }] }),
      ];
      const benign = script({ model: [table('plain', [column('label', 'text')])], filled: [] });
      await seed(benign);
      const scripted = script({ model, filled: [hostile], keys: { [hostile]: [[hostile]] } });
      const { report, failure } = await seed(scripted, { settings: { schemas: [hostile, 'public'] } });
      assert.ifError(failure);
      assert.deepEqual(outcomes(report), [['child', 'seeded', rows], [hostile, 'skipped', 'SEED_NOT_EMPTY']]);

      assert.ok(benign.calls[0]);
      const frame = (call: Call) => call.argv.filter((arg) => arg !== call.text).map((arg) => arg.replace(/\d+/g, '0'));
      for (const call of scripted.calls) {
        // A hostile name stays inside the one statement element. It adds no argument and no option.
        assert.deepEqual(frame(call), frame(benign.calls[0]));
        assert.ok(!call.text.includes('\0'));
      }
      const [write] = scripted.inserts();
      assert.ok(write);
      assert.ok(dialect.unwrap(write.text).includes(dialect.literal(hostile)), 'a hostile value is one quoted literal');
      const read = scripted.calls.find((call) => call.kind === 'keys');
      assert.ok(read);
      const inner = dialect.unwrap(read.text);
      const qualified = dialect.identifier(hostile) + '.' + dialect.identifier(hostile);
      assert.ok(inner.includes(qualified), 'a hostile name is one quoted identifier');
      assert.ok(scripted.calls[0]?.text.includes(dialect.literal(hostile)), 'a hostile schema name is one quoted literal');

      // A value the dialect cannot quote is refused. It is not sent in another form.
      const nul = script({ model: [table('child', [column('id'), column('ref', 'text')],
        { foreignKeys: [fk(['ref'], 'origin', ['label'])] }), table('origin', [column('label', 'text')])],
      filled: ['origin'], keys: { origin: [['a\0b']] } });
      const refused = await seed(nul);
      assert.ifError(refused.failure);
      assert.deepEqual(nul.inserts(), []);
      assert.deepEqual(outcomes(refused.report)[0]?.slice(0, 2), ['child', 'skipped']);
      assert.match(String(outcomes(refused.report)[0]?.[2]), /^SEED_[A-Z_]+$/);
    });
  });
}

/**
 * Declares the checks `plugin test` runs on a seeder plug-in. `build(op, params)` asks the plug-in
 * for the argv of one step and `parse(op, params, output)` hands it an output to read. The table
 * order, the row limits, the report and cancellation are the core's own steps for every seeder, so
 * they are not tested here. The scripted database answers of the full suite need a dialect fixture.
 */
export const pluginSeederChecks = (name: string, options: PluginOptions): Suite => declare(({ describe, it }) => {
  const { build, parse, maxArgumentBytes } = options;
  describe(`seeder conformance: ${name}`, () => {
    const settings = (schema: string) => ({ user: 'wren', name: 'shale', schemas: [schema] });
    it('builds the same catalog command for the same settings', async () => {
      const first = await build('catalog', { settings: settings('public') });
      assert.deepEqual(await build('catalog', { settings: settings('public') }), first);
      assert.ok(first.every((part) => Buffer.byteLength(part) <= maxArgumentBytes), 'each argument fits the exec limit');
    });

    it('keeps a hostile schema name inside one argument', async () => {
      const plain = await build('catalog', { settings: settings('public') });
      const loaded = await build('catalog', { settings: settings(hostile) });
      // A hostile name adds no argument and no option. It changes the one element that holds the statement.
      assert.equal(loaded.length, plain.length);
      assert.ok(loaded.filter((part, index) => part !== plain[index]).length <= 1);
    });

    it('refuses output it cannot read, and keeps answering', async () => {
      const output = { code: 0, stdout: 'this is not a catalog\n', stderr: '' };
      const reply = await parse('catalog', { settings: settings('public') }, output).catch((error: unknown) => {
        if (!(error instanceof Error && 'code' in error) || error.code !== 'PLUGIN_ERROR') throw error;
      });
      assert.ok(reply === undefined || ('failed' in reply && reply.failed) || ('tables' in reply && reply.tables.length === 0), 'unreadable output is never a catalog');
      assert.ok(Array.isArray(await build('catalog', { settings: settings('public') })));
    });
  });
});
