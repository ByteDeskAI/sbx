export { seederMethods } from '../../src/conformance/seeder.js';
import { seederChecks } from '../../src/conformance/seeder.js';
import { register } from './register.ts';

/** Registers the seeder port's conformance tests with `node:test`. The checks live in src/conformance/seeder.js. */
export const seederConformance = (name, options) => register(seederChecks(name, options));

// Removes one level of PostgreSQL E'...' quoting.
const unquote = (text) => text.replaceAll("''", "'").replaceAll('\\\\', '\\');
const quoted = "E'((?:[^'\\\\]|''|\\\\\\\\)*)'";

/** Canned answers for the PostgreSQL dialect, which runs psql and reads one JSON value. */
export const postgresDialect = Object.freeze({
  settings: { user: 'wren', name: 'shale' },
  statement(argv) {
    const text = argv.at(-1);
    const kind = text.includes('pg_attribute') ? 'catalog' : text.includes('INSERT INTO') ? 'insert' :
      text.includes('json_build_array') ? 'keys' : 'hasRows';
    return { kind, text };
  },
  table: (neutral, index) => ({ ...neutral, oid: 40 + index, kind: 'r' }),
  mentions: (text, { oid }) => new RegExp('\\b' + oid + '::oid').test(text),
  answer(kind, value) {
    const print = (data) => ({ code: 0, stdout: JSON.stringify(data) + '\n', stderr: '' });
    if (kind === 'error') {
      return { code: 3, stdout: '', stderr: `ERROR:  ${value.sqlstate}\nDETAIL:  Key (label)=(${value.detail}) already exists.\n` };
    }
    if (kind !== 'refused') return print(value);
    const { detail, ...outcome } = value;
    return { ...print(outcome), stderr: `DETAIL:  Failing row contains (${detail}).\n` };
  },
  // A guarded statement is a quoted DO body, and the statement it runs is quoted once more inside.
  unwrap(text) {
    const body = new RegExp('^DO ' + quoted + '; SELECT').exec(text)?.[1];
    const inner = body && new RegExp('EXECUTE ' + quoted).exec(unquote(body))?.[1];
    return inner ? unquote(inner) : text;
  },
  identifier: (value) => '"' + value.replaceAll('"', '""') + '"',
  literal: (value) => "E'" + value.replaceAll('\\', '\\\\').replaceAll("'", "''") + "'",
});
