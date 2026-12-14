import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  ensureLocalBinOnPath,
  ensureSbx,
  probeBinaryVersion,
  resolveExpectedVersion,
  runEnsureCli,
} from '../scripts/ensure-sbx.mts';

function home(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'sbx-discovery-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
void test('installer uses a private profile when SHELL is missing and appends exactly one newline', (t) => {
  for (const line of ['# setup', '# setup\n', '']) {
    const homeDir = home(t);
    const binDir = join(homeDir, '.local', 'bin');
    const fish = join(homeDir, '.config', 'fish');
    mkdirSync(fish, { recursive: true });
    const config = join(fish, 'config.fish');
    writeFileSync(config, line);
    const rc = join(homeDir, '.profile');
    if (line) writeFileSync(rc, line);
    const options = { homeDir, binDir, env: { PATH: '' }, modifyShellRc: true };
    assert.deepEqual(ensureLocalBinOnPath(options).updatedRcFiles, [rc, config]);
    for (const file of [config, rc]) {
      const content = readFileSync(file, 'utf8');
      assert.ok(content.startsWith((line ? '# setup\n' : '') + (file === rc ? 'export PATH' : 'fish_add_path')));
    }
    assert.deepEqual(ensureLocalBinOnPath(options).updatedRcFiles, []);
  }
});
void test('directory candidates, failed probes and non-Error download failures retain a useful outcome', async (t) => {
  const root = home(t);
  assert.equal(probeBinaryVersion(root, {}), null);
  assert.equal(resolveExpectedVersion({ expectedVersion: 'v1.2.3' }), '1.2.3');
  const env = {
    HOME: root,
    PATH: '',
    SBX_ARCH: 'x64',
    SBX_OS: 'linux',
    SBX_EXPECTED_VERSION: '1.2.3',
    SBX_NO_SHELL_RC: '1',
  };
  const failed = await ensureSbx({ env, fetchImpl: () => Promise.reject('offline fixture') });
  assert.ok(!failed.ok);
  assert.equal(failed.message, 'offline fixture');
  const name = 'sbx-1.2.3-linux-amd64';
  const source = '#!/bin/sh\n[ "$1" = "--help" ]\n';
  const digest = createHash('sha256').update(source).digest('hex');
  const files = new Map([
    [name, source],
    [name + '.sha256', digest + '  ' + name],
  ]);
  const installed = await ensureSbx({
    env,
    fetchImpl: async (url) => {
      const data = files.get(url.slice(url.lastIndexOf('/') + 1));
      return new Response(data, { status: data ? 200 : 404 });
    },
  });
  assert.ok(installed.ok, JSON.stringify(installed));
  assert.equal(installed.version, '1.2.3');
  assert.equal(probeBinaryVersion(installed.binaryPath, env), null);
});
void test('a missing harness argument falls back to the environment and non-directory lock paths report failure', async (t) => {
  const root = home(t);
  const env = { HOME: root, PATH: '', SBX_OS: 'unsupported', CODEX_HOME: root };
  let output = '';
  const code = await runEnsureCli(['--hook', '--harness'], {
    env,
    stdout: (text) => {
      output += text;
    },
  });
  assert.equal(code, 0);
  assert.match(output, /UNSUPPORTED_PLATFORM/);
  const file = join(root, 'file');
  writeFileSync(file, 'unchanged');
  const failed = await ensureSbx({
    dataDir: file,
    env: { HOME: root, PATH: '' },
    fetchImpl: () => assert.fail('no network'),
  });
  assert.ok(!failed.ok);
  assert.equal(failed.code, 'PROVISION_FAILED');
  assert.equal(readFileSync(file, 'utf8'), 'unchanged');
});
