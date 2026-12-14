import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import test, { type TestContext } from 'node:test';
import { ensureSbx, type EnsureSbxOptions } from '../scripts/ensure-sbx.mts';

const binary = '#!/bin/sh\necho sbx 1.2.3\n';
const archive = 'sbx-1.2.3-linux-amd64.tar.gz';
const bundle = 'ryanhelms-sbx-1.2.3.tgz';
function home(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'sbx-archive-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
function pack(root: string, entry: string, body: string): Buffer {
  const dir = mkdtempSync(join(root, 'stage-'));
  mkdirSync(dirname(join(dir, entry)), { recursive: true });
  writeFileSync(join(dir, entry), body);
  return execFileSync('tar', ['-czf', '-', '-C', dir, '.']);
}
function release(root: string, name: string, bytes: Buffer): EnsureSbxOptions {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const assets = new Map<string, string | Uint8Array<ArrayBuffer>>([
    [name, new Uint8Array(bytes)],
    [name + '.sha256', createHash('sha256').update(bytes).digest('hex') + '  ' + name],
    [name + '.sig', sign(null, bytes, privateKey).toString('base64')],
  ]);
  return {
    env: {
      HOME: root,
      PATH: root,
      SBX_RELEASE_PUBLIC_KEY: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    },
    expectedVersion: '1.2.3',
    platform: 'linux',
    arch: 'x64',
    dataDir: root,
    modifyShellRc: false,
    fetchImpl: (url) => {
      const item = assets.get(url.slice(url.lastIndexOf('/') + 1));
      return Promise.resolve(new Response(item, { status: item === undefined ? 404 : 200 }));
    },
  };
}
void test('signed binary archives support bin and nested release directories and report PATH shadowing', async (t) => {
  for (const entry of ['bin/sbx', 'release/sbx']) {
    const root = home(t);
    writeFileSync(join(root, 'sbx'), '#!/bin/sh\necho unknown\n', { mode: 0o755 });
    const result = await ensureSbx(release(root, archive, pack(root, entry, binary)));
    assert.ok(result.ok, JSON.stringify(result));
    assert.equal(result.signatureVerified, true);
    assert.equal(execFileSync(result.binaryPath, ['--version'], { encoding: 'utf8' }), 'sbx 1.2.3\n');
    assert.ok(result.notices.some((note) => note.includes('Outdated sbx')));
  }
});
void test('invalid binary and package archives clean staging and preserve an existing release', async (t) => {
  for (const name of [bundle, archive]) {
    const root = home(t);
    const old = join(root, 'releases', '1.2.3', 'old');
    mkdirSync(dirname(old), { recursive: true });
    writeFileSync(old, 'keep');
    for (const [bytes, code] of [
      [Buffer.from('bad'), 'ARCHIVE_EXTRACT_FAILED'],
      [pack(root, 'notes', 'missing entry'), 'ARCHIVE_INVALID'],
    ] as const) {
      const result = await ensureSbx(release(root, name, bytes));
      assert.ok(!result.ok);
      assert.equal(result.code, code);
      assert.equal(existsSync(old), true);
      assert.deepEqual(readdirSync(join(root, 'releases')), ['1.2.3']);
      assert.equal(existsSync(join(root, '.provision.lock')), false);
    }
    if (name === bundle) {
      const result = await ensureSbx(
        release(root, name, pack(root, 'package/bin/sbx.js', 'console.log("sbx 1.2.3")')),
      );
      assert.ok(result.ok, JSON.stringify(result));
      assert.equal(existsSync(old), false);
      assert.equal(result.installedFormat, 'package-bundle');
    }
  }
});
void test('waiting installer rechecks PATH and local installations after lock handoff', async (t) => {
  for (const onPath of [true, false]) {
    const root = home(t);
    const lock = join(root, '.provision.lock');
    writeFileSync(lock, 'busy');
    const target = join(onPath ? root : join(root, '.local', 'bin'), 'sbx');
    const pending = ensureSbx({
      dataDir: root,
      env: { HOME: root, PATH: root },
      expectedVersion: '1.2.3',
      modifyShellRc: false,
      fetchImpl: () => Promise.reject(new Error('unexpected download')),
    });
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, binary, { mode: 0o755 });
    rmSync(lock);
    const result = await pending;
    assert.ok(result.ok, JSON.stringify(result));
    assert.equal(result.status, 'already-installed');
    assert.equal(result.pathSurface.alreadyOnPath, onPath);
    assert.equal(existsSync(lock), false);
  }
});
void test('direct launcher preserves child status, signal and path and reports platform refusal', (t) => {
  const root = home(t);
  const dir = join(root, '.local', 'bin');
  const env = { HOME: root, SBX_EXPECTED_VERSION: '1.2.3', SBX_NO_SHELL_RC: '1', PATH: '' };
  const invoke = (arg: string) =>
    spawnSync(process.execPath, ['scripts/sbx-launch.mts', arg], {
      env: { ...env, SBX_OS: 'unsupported' },
      encoding: 'utf8',
      timeout: 10000,
    });
  assert.equal(invoke('fail').status, 127);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'sbx'),
    '#!/bin/sh\ncase "$1" in --version) echo sbx 1.2.3;; stop) kill -TERM $$;; *) echo "$PATH";exit 19;; esac\n',
    { mode: 0o755 },
  );
  const result = invoke('path');
  assert.equal(result.status, 19, result.stderr);
  assert.equal(result.stdout.trim(), dir);
  assert.equal(invoke('stop').signal, 'SIGTERM');
});
