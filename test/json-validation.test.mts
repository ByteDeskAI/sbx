import assert from 'node:assert/strict';
import test from 'node:test';
import { isData } from '../src/data.ts';
import { parseJson } from '../src/detect/text.ts';

void test('the detector accepts deeply nested JSON within its byte limit', () => {
  const depth = 20000;
  const text = '['.repeat(depth) + '42' + ']'.repeat(depth);
  let item = parseJson({ path: 'nested.json', text });
  for (let level = 0; level < depth; level++) {
    assert.ok(Array.isArray(item) && item.length === 1);
    const child = item[0];
    assert.ok(child !== undefined);
    item = child;
  }
  assert.equal(item, 42);
});

void test('a shared subtree is data, a back edge or non-JSON leaf is not', () => {
  const shared = { nested: ['ok', null, false, 0] };
  assert.ok(isData({ left: shared, right: shared }));
  const cycle: object[] = [];
  cycle.push({ cycle });
  assert.equal(isData(cycle), false);
  for (const invalid of [undefined, 1n, Symbol(), NaN, Infinity, new Date(), new Map(), () => true]) {
    assert.equal(isData([shared, { invalid }]), false);
  }
  assert.throws(() => parseJson({ path: 'bad.json', text: '{"n": 1e999}' }), { code: 'DETECT_INVALID_FILE' });
});
