import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const request: unknown = JSON.parse(readFileSync(0, 'utf8'));
assert.ok(request && typeof request === 'object' && 'id' in request && typeof request.id === 'string'
  && 'op' in request && typeof request.op === 'string');
const index = process.argv.findIndex((arg, i) => i >= 2 && i % 2 === 0 && arg === request.op);
assert.ok(index >= 2);
const reply = process.argv[index + 1];
assert.ok(reply);
process.stdout.write('{"spi":"0.2","provider":"fixture","id":' + JSON.stringify(request.id) + ',' + reply + '}\n');
