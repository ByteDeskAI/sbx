import assert from 'node:assert/strict';
import test from 'node:test';
import { archiveMetadata } from '../scripts/local-npm.mts';

void test('offline packing accepts only one versioned local tarball', () => {
  const row = { filename: 'ryanhelms-sbx-0.1.0-alpha.2.tgz', version: '0.1.0-alpha.2' };
  assert.deepEqual(archiveMetadata(JSON.stringify([{...row, files: []}])), row);
  for (const invalid of [null, {}, [], [row, row], [null], [0], [{}], [{version: 0}], [{filename: row.filename}],
    [{...row, version: null}], [{...row, version: ''}], [{...row, filename: true}], [{...row, filename: '../x.tgz'}],
    [{...row, filename: '/x.tgz'}], [{...row, filename: 'file.zip'}]]) {
    assert.throws(() => archiveMetadata(JSON.stringify(invalid)), /single package|metadata/);
  }
  assert.throws(() => archiveMetadata('invalid'), SyntaxError);
});
