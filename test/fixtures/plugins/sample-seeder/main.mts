// A seeder dialect for an invented database client, `tinydb`. It builds one argv per step and
// reads what the client printed: one JSON value per line. It never reaches a database itself.
// The first argument names a fault for the tests.
import { createInterface } from 'node:readline';

const [mode = 'ok'] = process.argv.slice(2);
type Id = number | string;
type Reply = { id: Id; result: object } | { id: Id; error: { code: number; message: string } };
const send = (msg: Reply) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
interface Table { schema: string; name: string }
type Operation = 'catalog' | 'hasRows' | 'keys' | 'insert';
interface Build { phase: 'build'; op: Operation; settings?: { schemas: string[] }; table?: Table; columns?: string[]; rows?: object[] }
interface Parse { phase: 'parse'; op: Operation; output: { code: number; stdout: string } }
function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item: unknown) => typeof item === 'string');
}
function valid(value: unknown): value is Build | Parse {
  if (!value || typeof value !== 'object' || !('op' in value) || !('phase' in value) ||
    typeof value.op !== 'string' || !['catalog', 'hasRows', 'keys', 'insert'].includes(value.op)) return false;
  if (value.phase === 'parse') {
    if (!('output' in value)) return false;
    const { output } = value;
    return !!output && typeof output === 'object' && 'code' in output && typeof output.code === 'number' &&
      'stdout' in output && typeof output.stdout === 'string';
  }
  if (value.phase !== 'build') return false;
  if (value.op === 'catalog') return 'settings' in value && !!value.settings && typeof value.settings === 'object' &&
    'schemas' in value.settings && strings(value.settings.schemas);
  if (!('table' in value) || !value.table || typeof value.table !== 'object' ||
    !('schema' in value.table) || typeof value.table.schema !== 'string' ||
    !('name' in value.table) || typeof value.table.name !== 'string') return false;
  if (value.op === 'keys') return 'columns' in value && strings(value.columns);
  if (value.op === 'insert') return 'rows' in value && Array.isArray(value.rows) &&
    value.rows.every((row: unknown) => !!row && typeof row === 'object');
  return true;
}
const quote = (name: string) => '"' + name.replaceAll('"', '""') + '"';
function statement(input: Build): string {
  if (input.op === 'catalog' && input.settings) return 'CATALOG ' + input.settings.schemas.map(quote).join(',');
  if (!input.table) throw new Error('Missing table');
  const target = quote(input.table.schema) + '.' + quote(input.table.name);
  if (input.op === 'keys' && input.columns) return 'KEYS ' + target + ' ' + input.columns.map(quote).join(',');
  if (input.op === 'hasRows') return 'COUNT ' + target;
  return 'INSERT ' + target + ' ' + JSON.stringify(input.rows);
}

function parse({ op, output: { code, stdout } }: Parse): object {
  const lines = stdout.split('\n').filter(Boolean).map((text): unknown => JSON.parse(text));
  const first = lines[0];
  if (code !== 0) {
    const state = first && typeof first === 'object' && 'sqlstate' in first ? first.sqlstate : undefined;
    return { failed: typeof state === 'string' && /^[0-9A-Z]{5}$/.test(state) ? state : 'XX000' };
  }
  if (op === 'catalog') return { tables: lines };
  if (op === 'hasRows') return { hasRows: Number(first) > 0 };
  if (op === 'keys') return { keys: lines };
  if (mode === 'verbose') return { status: 'private-row-4815' };
  if (!first || typeof first !== 'object') throw new Error('Missing result');
  return first;
}

createInterface({ input: process.stdin }).on('line', (line: string) => {
  const request: unknown = JSON.parse(line);
  if (!request || typeof request !== 'object' || !('method' in request) || typeof request.method !== 'string') return;
  const { method } = request;
  if (method === 'shutdown') return process.exit(0);
  if (!('id' in request) || (typeof request.id !== 'number' && typeof request.id !== 'string')) return;
  const { id } = request;
  const params = 'params' in request ? request.params : undefined;
  if (method === 'initialize') return send({ id, result: { protocolVersion: 1, name: 'sample-seeder', methods: ['seed'] } });
  if (method !== 'seed') return send({ id, error: { code: -32601, message: 'Unknown method' } });
  try {
    if (!valid(params)) throw new Error('Invalid seed request');
    if (mode === 'hang' && params.op === 'insert') return undefined;
    if (params.phase === 'build') return send({ id, result: { argv: ['tinydb', '--json', '-c', statement(params)] } });
    return send({ id, result: parse(params) });
  } catch {
    return send({ id, error: { code: -32000, message: 'The output is not a tinydb reply.' } });
  }
});
