import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import { ensureLocalBinOnPath, ensureSbx, runEnsureCli } from '../scripts/ensure-sbx.mts';
import { launchSbx } from '../scripts/sbx-launch.mts';
function home(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'sbx-launcher-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
void test('installer CLI reports first installation, replacement and quiet path notices offline', async (t) => {
  const root = home(t);
  const env = {
    HOME: root,
    PATH: '',
    SBX_EXPECTED_VERSION: '1.2.3',
    SBX_OS: 'linux',
    SBX_ARCH: 'x64',
    SBX_NO_SHELL_RC: '1',
  };
  const name = 'sbx-1.2.3-linux-amd64';
  const source = '#!/bin/sh\necho sbx 1.2.3\n';
  const digest = createHash('sha256').update(source).digest('hex');
  const files = new Map([
    [name, source],
    [name + '.sha256', digest + '  ' + name],
  ]);
  t.mock.method(globalThis, 'fetch', async (url: string): Promise<Response> => {
    const data = files.get(url.slice(url.lastIndexOf('/') + 1));
    return new Response(data, { status: data ? 200 : 404 });
  });
  async function invoke(...argv: string[]): Promise<string> {
    let output = '';
    const code = await runEnsureCli(argv, {
      env,
      stdout: (text) => {
        output += text;
      },
      stderr: (text) => assert.fail(text),
    });
    assert.equal(code, 0);
    return output;
  }
  assert.match(await invoke(), /Installed sbx v1\.2\.3/);
  assert.match(await invoke('--force'), /Updated sbx v1\.2\.3/);
  assert.match(await invoke('--quiet'), /PATH/);
  for (const [entry, binDir] of [
    ['~', root],
    ['~/.local/bin', join(root, '.local', 'bin')],
  ] as const) {
    assert.equal(
      ensureLocalBinOnPath({ homeDir: root, env: { PATH: entry }, binDir, modifyShellRc: false }).alreadyOnPath,
      true,
    );
  }
});
void test('lock timeout leaves another installer’s fresh lock intact', async (t) => {
  const root = home(t);
  const lock = join(root, '.provision.lock');
  writeFileSync(lock, 'owned');
  const now = Date.now();
  let first = true;
  t.mock.method(Date, 'now', () => {
    if (first) {
      first = false;
      return now;
    }
    return now + 26000;
  });
  const result = await ensureSbx({
    dataDir: root,
    env: { HOME: root },
    fetchImpl: () => assert.fail('no download'),
  });
  assert.ok(!result.ok);
  assert.equal(result.code, 'LOCK_TIMEOUT');
  assert.ok(existsSync(lock));
});
void test('launcher forwards termination to its own child and removes both listeners', async (t) => {
  const root = home(t);
  const dir = join(root, '.local', 'bin');
  mkdirSync(dir, { recursive: true });
  const env = {
    HOME: root,
    PATH: root,
    SBX_EXPECTED_VERSION: '1.2.3',
    SBX_NO_SHELL_RC: '1',
    SBX_OS: 'unsupported',
  };
  assert.deepEqual(await launchSbx([], { env }), { exitCode: 127, signal: null });
  const before = process.listeners('SIGTERM');
  const interrupts = process.listeners('SIGINT');
  writeFileSync(
    join(dir, 'sbx'),
    '#!/bin/sh\nif [ "$1" = "--version" ]; then echo sbx 1.2.3;exit 0;fi\nexec "' +
      process.execPath +
      '" -e \'require("node:fs").writeFileSync(process.env.HOME+"/ready","");setTimeout(()=>process.exit(80),10000)\'\n',
    { mode: 0o755 },
  );
  const pending = launchSbx(['run'], { env });
  const end = Date.now() + 8000;
  while (!existsSync(join(root, 'ready')) && Date.now() < end) await delay(20);
  const handler = process.listeners('SIGTERM').find((fn) => !before.includes(fn));
  assert.ok(handler);
  handler('SIGTERM');
  assert.deepEqual(await pending, { exitCode: 0, signal: 'SIGTERM' });
  assert.deepEqual(process.listeners('SIGTERM'), before);
  assert.deepEqual(process.listeners('SIGINT'), interrupts);
});
