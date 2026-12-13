import { json, textField } from './json.mts';

interface ReleaseServer { baseUrl: string; requests: string[]; close(): Promise<void> }
interface ChildOptions {env?: NodeJS.ProcessEnv; timeoutMs?: number}
interface Exit {status: number | null; stdout: string; stderr: string}
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { createServer } from 'node:http';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ensureSbx,
  resolvePlatformTarget,
} from '../scripts/ensure-sbx.mts';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const ensureScript = join(repoRoot, 'scripts', 'ensure-sbx.mts');
const launchScript = join(repoRoot, 'scripts', 'sbx-launch.mts');

/**
 * Create a tar.gz archive in `scratchDir` containing the files inside `sourceDir`.
 */
async function buildTarGz(scratchDir: string, archiveName: string, sourceDir: string, entries: readonly string[]): Promise<Buffer> {
  const archivePath = join(scratchDir, archiveName);
  const tar = spawnSync('tar', ['-czf', archivePath, '-C', sourceDir, ...entries], {
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.ifError(tar.error);
  assert.equal(tar.status, 0, tar.stderr);
  return await readFile(archivePath);
}

/**
 * Start an ephemeral loopback HTTP server serving an in-memory map of release assets.
 */
async function startReleaseServer(assets: ReadonlyMap<string, string | Buffer>): Promise<ReleaseServer> {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    const reqPath = (req.url ?? '/').replace(/^\/+/, '');
    requests.push(reqPath);
    const body = assets.get(reqPath);
    if (body === undefined) {
      res.statusCode = 404;
      res.end('not found');
      return;
    }
    res.statusCode = 200;
    res.end(body);
  });

  await new Promise<void>((resolveListen) => {
    server.listen(0, '127.0.0.1', () => resolveListen(undefined));
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    requests,
    close: () => new Promise<void>((resolveClose, rejectClose) => {
      server.close((err) => (err ? rejectClose(err) : resolveClose()));
    }),
  };
}

/**
 * Build a minimal POSIX executable script emulating an `sbx` binary at `version`.
 */
function syntheticSbxBinary(version: string): string {
  return [
    '#!/bin/sh',
    'if [ "$1" = "--version" ] || [ "$1" = "-v" ]; then',
    `  printf 'sbx %s\\n' '${version}'`,
    '  exit 0',
    'fi',
    'if [ "$1" = "--help" ] || [ "$1" = "-h" ]; then',
    "  printf 'Usage: sbx <command>\\n'",
    '  exit 0',
    'fi',
    `printf 'sbx-ran:%s:%s\\n' '${version}' "$*"`,
    '',
  ].join('\n');
}

void test('missing-binary install path downloads OS/arch archive, verifies SHA-256 + Ed25519 signature, installs 0755 to ~/.local/bin/sbx, surfaces PATH, and fast-paths on repeat runs', async (t) => {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'sbx-ensure-test-')));
  t.after(() => rm(scratch, { recursive: true, force: true }));

  const homeDir = join(scratch, 'home');
  const emptyPathDir = join(scratch, 'system-bin');
  const buildDir = join(scratch, 'build');
  const claudeEnvFile = join(scratch, 'claude.env');
  await Promise.all([
    mkdir(homeDir, { recursive: true }),
    mkdir(emptyPathDir, { recursive: true }),
    mkdir(buildDir, { recursive: true }),
  ]);
  await writeFile(join(homeDir, '.zshrc'), '# user zshrc\n', 'utf8');

  const expectedVersion = '0.1.0-alpha.0';
  const target = resolvePlatformTarget();
  const assetName = `sbx-${expectedVersion}-${target.os}-${target.arch}.tar.gz`;

  await writeFile(join(buildDir, 'sbx'), syntheticSbxBinary(expectedVersion), { mode: 0o755 });
  await chmod(join(buildDir, 'sbx'), 0o755);
  const archiveBytes = await buildTarGz(scratch, assetName, buildDir, ['sbx']);
  const sha256 = createHash('sha256').update(archiveBytes).digest('hex');
  const checksumsBody = `${sha256}  ${assetName}\n`;

  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const signatureBase64 = cryptoSign(null, Buffer.from(checksumsBody, 'utf8'), privateKey).toString('base64');

  const assets = new Map<string, string | Buffer>([
    [assetName, archiveBytes],
    ['checksums.txt', checksumsBody],
    ['checksums.txt.sig', `${signatureBase64}\n`],
  ]);
  const server = await startReleaseServer(assets);
  t.after(() => server.close());

  const envWithoutLocalBin = {
    HOME: homeDir,
    SHELL: '/bin/zsh',
    PATH: `/usr/bin${delimiter}/bin${delimiter}${emptyPathDir}`,
    CLAUDE_ENV_FILE: claudeEnvFile,
  };

  // 1. Missing-binary install path
  const first = await ensureSbx({
    env: envWithoutLocalBin,
    homeDir,
    expectedVersion,
    releaseBaseUrl: server.baseUrl,
    publicKeyPem,
  });

  assert.equal(first.ok, true);
  assert.equal(first.status, 'installed');
  assert.equal(first.version, expectedVersion);
  assert.equal(first.installedFormat, 'binary-archive');
  assert.equal(first.sha256, sha256);
  assert.equal(first.signatureVerified, true);

  const installedBin = join(homeDir, '.local', 'bin', 'sbx');
  assert.equal(first.binaryPath, installedBin);
  const binStat = await stat(installedBin);
  assert.equal(binStat.mode & 0o777, 0o755, 'installed ~/.local/bin/sbx must be mode 0755');

  const execCheck = spawnSync(installedBin, ['--version'], { encoding: 'utf8' });
  assert.equal(execCheck.status, 0);
  assert.equal(execCheck.stdout.trim(), `sbx ${expectedVersion}`);

  // Verify ~/.local/bin was surfaced to shell RC and CLAUDE_ENV_FILE
  assert.equal(first.pathSurface.alreadyOnPath, false);
  assert.equal(first.pathSurface.claudeEnvUpdated, true);
  assert.deepEqual(first.pathSurface.updatedRcFiles, [join(homeDir, '.zshrc')]);
  const zshrcAfterFirst = await readFile(join(homeDir, '.zshrc'), 'utf8');
  assert.match(zshrcAfterFirst, /export PATH="\$HOME\/\.local\/bin:\$PATH"/);
  const claudeEnvContent = await readFile(claudeEnvFile, 'utf8');
  assert.match(claudeEnvContent, /export PATH="\$HOME\/\.local\/bin:\$PATH"/);

  // 2. Already-installed fast path (network tripwire ensures zero fetches)
  const tripwireFetch = async () => {
    throw new Error('fast path must not perform any network fetch');
  };
  const second = await ensureSbx({
    env: envWithoutLocalBin,
    homeDir,
    expectedVersion,
    fetchImpl: tripwireFetch,
  });

  assert.equal(second.ok, true);
  assert.equal(second.status, 'already-installed');
  assert.equal(second.binaryPath, installedBin);
  assert.equal(second.version, expectedVersion);

  // Ensure shell RC was NOT duplicated on repeat invocation
  const zshrcAfterSecond = await readFile(join(homeDir, '.zshrc'), 'utf8');
  assert.equal(zshrcAfterSecond, zshrcAfterFirst);

  // 3. Already-installed fast path when ~/.local/bin IS on PATH (zero PATH warnings)
  const envWithLocalBin = {
    ...envWithoutLocalBin,
    PATH: `${join(homeDir, '.local', 'bin')}${delimiter}${envWithoutLocalBin.PATH}`,
  };
  const third = await ensureSbx({
    env: envWithLocalBin,
    homeDir,
    expectedVersion,
    fetchImpl: tripwireFetch,
  });
  assert.equal(third.ok, true);
  assert.equal(third.status, 'already-installed');
  assert.equal(third.pathSurface.alreadyOnPath, true);
  assert.deepEqual(third.notices, []);
});

void test('already-installed fast path detects sbx already on PATH outside ~/.local/bin without writing to ~/.local/bin', async (t) => {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'sbx-path-fast-')));
  t.after(() => rm(scratch, { recursive: true, force: true }));

  const homeDir = join(scratch, 'home');
  const customBinDir = join(scratch, 'opt-bin');
  await Promise.all([mkdir(homeDir, { recursive: true }), mkdir(customBinDir, { recursive: true })]);

  const expectedVersion = '0.1.0-alpha.0';
  const preinstalled = join(customBinDir, 'sbx');
  await writeFile(preinstalled, syntheticSbxBinary(expectedVersion), { mode: 0o755 });
  await chmod(preinstalled, 0o755);

  const outcome = await ensureSbx({
    env: {
      HOME: homeDir,
      PATH: `${customBinDir}${delimiter}/usr/bin${delimiter}/bin`,
    },
    homeDir,
    expectedVersion,
    fetchImpl: async () => {
      throw new Error('must not download when expected version is already on PATH');
    },
  });

  assert.equal(outcome.ok, true);
  assert.equal(outcome.status, 'already-installed');
  assert.equal(outcome.binaryPath, preinstalled);
  assert.equal(outcome.pathSurface.alreadyOnPath, true);
  await assert.rejects(stat(join(homeDir, '.local', 'bin', 'sbx')), { code: 'ENOENT' });
});

void test('outdated binary is upgraded and bundled @ryanhelms/sbx release tarball fallback installs cleanly', async (t) => {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'sbx-upgrade-bundle-')));
  t.after(() => rm(scratch, { recursive: true, force: true }));

  const homeDir = join(scratch, 'home');
  const localBin = join(homeDir, '.local', 'bin');
  const pkgBuild = join(scratch, 'pkg-stage');
  await Promise.all([
    mkdir(localBin, { recursive: true }),
    mkdir(join(pkgBuild, 'package', 'bin'), { recursive: true }),
  ]);

  // Seed an outdated 0.0.1 binary at ~/.local/bin/sbx
  await writeFile(join(localBin, 'sbx'), syntheticSbxBinary('0.0.1'), { mode: 0o755 });
  await chmod(join(localBin, 'sbx'), 0o755);

  // Build a synthetic ryanhelms-sbx-0.1.0-alpha.0.tgz package bundle
  const expectedVersion = '0.1.0-alpha.0';
  await writeFile(
    join(pkgBuild, 'package', 'package.json'),
    JSON.stringify({ name: '@ryanhelms/sbx', version: expectedVersion }, null, 2),
    'utf8',
  );
  await writeFile(
    join(pkgBuild, 'package', 'bin', 'sbx.js'),
    [
      '#!/usr/bin/env node',
      'const args = process.argv.slice(2);',
      `if (args.includes('--version')) { console.log('sbx ${expectedVersion}'); process.exit(0); }`,
      "if (args.includes('--help')) { console.log('Usage: sbx'); process.exit(0); }",
      'console.log("bundle-ok:" + args.join(","));',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );

  const bundleName = `ryanhelms-sbx-${expectedVersion}.tgz`;
  const bundleBytes = await buildTarGz(scratch, bundleName, pkgBuild, ['package']);
  const bundleSha = createHash('sha256').update(bundleBytes).digest('hex');

  const server = await startReleaseServer(new Map<string, string | Buffer>([
    [bundleName, bundleBytes],
    [`${bundleName}.sha256`, `${bundleSha}  ${bundleName}\n`],
  ]));
  t.after(() => server.close());

  // A real sbx on the developer's PATH could satisfy this historical version.
  await symlink(process.execPath, join(localBin, 'node'));
  const env = {
    HOME: homeDir,
    PATH: [localBin, '/usr/bin', '/bin'].join(delimiter),
  };

  const upgraded = await ensureSbx({
    env,
    homeDir,
    expectedVersion,
    releaseBaseUrl: server.baseUrl,
  });

  assert.equal(upgraded.ok, true);
  assert.equal(upgraded.status, 'updated');
  assert.equal(upgraded.installedFormat, 'package-bundle');
  assert.equal(upgraded.version, expectedVersion);

  const shimStat = await stat(join(localBin, 'sbx'));
  assert.equal(shimStat.mode & 0o777, 0o755);

  const runInstalled = spawnSync(join(localBin, 'sbx'), ['doctor'], { env, encoding: 'utf8' });
  assert.equal(runInstalled.status, 0, runInstalled.stderr);
  assert.equal(runInstalled.stdout.trim(), 'bundle-ok:doctor');
});

void test('checksum mismatch and invalid signature fail closed without writing ~/.local/bin/sbx', async (t) => {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'sbx-security-')));
  t.after(() => rm(scratch, { recursive: true, force: true }));

  const homeDir = join(scratch, 'home');
  await mkdir(homeDir, { recursive: true });

  const expectedVersion = '0.1.0-alpha.0';
  const target = resolvePlatformTarget();
  const rawBinaryName = `sbx-${expectedVersion}-${target.os}-${target.arch}`;
  const binaryBytes = Buffer.from(syntheticSbxBinary(expectedVersion), 'utf8');
  const realSha = createHash('sha256').update(binaryBytes).digest('hex');
  const wrongSha = '0'.repeat(64);

  // 1. Checksum mismatch
  const badChecksumServer = await startReleaseServer(new Map<string, string | Buffer>([
    [rawBinaryName, binaryBytes],
    [`${rawBinaryName}.sha256`, `${wrongSha}  ${rawBinaryName}\n`],
  ]));
  t.after(() => badChecksumServer.close());

  const mismatch = await ensureSbx({
    env: { HOME: homeDir, PATH: '/usr/bin:/bin' },
    homeDir,
    expectedVersion,
    releaseBaseUrl: badChecksumServer.baseUrl,
    modifyShellRc: false,
  });
  assert.equal(mismatch.ok, false);
  if (mismatch.ok) throw new Error('expected checksum mismatch failure');
  assert.equal(mismatch.code, 'CHECKSUM_MISMATCH');
  await assert.rejects(stat(join(homeDir, '.local', 'bin', 'sbx')), { code: 'ENOENT' });

  // 2. Signature verification failure with wrong key
  const { publicKey: trustedPublic } = generateKeyPairSync('ed25519');
  const { privateKey: attackerPrivate } = generateKeyPairSync('ed25519');
  const checksumDoc = `${realSha}  ${rawBinaryName}\n`;
  const forgedSig = cryptoSign(null, Buffer.from(checksumDoc, 'utf8'), attackerPrivate).toString('base64');

  const badSigServer = await startReleaseServer(new Map<string, string | Buffer>([
    [rawBinaryName, binaryBytes],
    [`${rawBinaryName}.sha256`, checksumDoc],
    [`${rawBinaryName}.sha256.sig`, forgedSig],
  ]));
  t.after(() => badSigServer.close());

  const invalidSig = await ensureSbx({
    env: { HOME: homeDir, PATH: '/usr/bin:/bin' },
    homeDir,
    expectedVersion,
    releaseBaseUrl: badSigServer.baseUrl,
    publicKeyPem: trustedPublic.export({ type: 'spki', format: 'pem' }).toString(),
    modifyShellRc: false,
  });
  assert.equal(invalidSig.ok, false);
  if (invalidSig.ok) throw new Error('expected signature verification failure');
  assert.equal(invalidSig.code, 'SIGNATURE_INVALID');
  await assert.rejects(stat(join(homeDir, '.local', 'bin', 'sbx')), { code: 'ENOENT' });
});

/**
 * Spawn a child process asynchronously so the parent event loop can serve loopback HTTP requests.
 */
async function spawnAsync(command: string, args: readonly string[], options: ChildOptions = {}): Promise<Exit> {
  return await new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, [...args], {
      env: options.env ?? process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => child.kill('SIGKILL'), options.timeoutMs ?? 15_000);
    child.on('error', (err) => {
      clearTimeout(timer);
      rejectPromise(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolvePromise({ status: code, stdout, stderr });
    });
  });
}

void test('SessionStart hooks, CLI launcher, and SKILL.md preflight wire automatic provisioning end-to-end', async (t) => {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'sbx-hook-launcher-')));
  t.after(() => rm(scratch, { recursive: true, force: true }));

  // Verify plugin hook configs and SKILL.md preflight docs
  const [antigravityHooksRaw, claudeHooksRaw, skillMarkdown] = await Promise.all([
    readFile(join(repoRoot, 'hooks.json'), 'utf8'),
    readFile(join(repoRoot, 'hooks', 'hooks.json'), 'utf8'),
    readFile(join(repoRoot, 'skills', 'sbx', 'SKILL.md'), 'utf8'),
  ]);
  const antigravityHooks = json(antigravityHooksRaw);
  const claudeHooks = json(claudeHooksRaw);
  assert.match(textField(antigravityHooks, 'sbx-bootstrap', 'SessionStart', 0, 'command'), /ensure-sbx\.mts --hook/);
  assert.match(textField(claudeHooks, 'hooks', 'SessionStart', 0, 'hooks', 0, 'command'), /ensure-sbx\.mts" --hook/);
  assert.match(skillMarkdown, /## Preflight: Automatic `sbx` Binary Provisioning/);
  assert.match(skillMarkdown, /scripts\/ensure-sbx\.mts/);

  const homeDir = join(scratch, 'home');
  await mkdir(homeDir, { recursive: true });

  const expectedVersion = '0.1.0-alpha.0';
  const target = resolvePlatformTarget();
  const rawBinaryName = `sbx-${expectedVersion}-${target.os}-${target.arch}`;
  const binaryBytes = Buffer.from(syntheticSbxBinary(expectedVersion), 'utf8');
  const sha = createHash('sha256').update(binaryBytes).digest('hex');

  const server = await startReleaseServer(new Map<string, string | Buffer>([
    [rawBinaryName, binaryBytes],
    [`${rawBinaryName}.sha256`, `${sha}  ${rawBinaryName}\n`],
  ]));
  t.after(() => server.close());

  // 1. Run SessionStart hook in Claude mode when binary is missing -> auto-provisions and emits SessionStart envelope
  const hookEnv = {
    ...process.env,
    HOME: homeDir,
    PATH: '/usr/bin:/bin',
    SBX_RELEASE_BASE_URL: server.baseUrl,
    SBX_EXPECTED_VERSION: expectedVersion,
    SBX_NO_SHELL_RC: '1',
  };
  const claudeHookRun = await spawnAsync(
    process.execPath,
    [ensureScript, '--hook', '--harness', 'claude'],
    { env: hookEnv },
  );
  assert.equal(claudeHookRun.status, 0, claudeHookRun.stderr);
  const claudeEnvelope = json(claudeHookRun.stdout.trim());
  assert.equal(textField(claudeEnvelope, 'hookSpecificOutput', 'hookEventName'), 'SessionStart');
  assert.match(textField(claudeEnvelope, 'hookSpecificOutput', 'additionalContext'), /Provisioned sbx/);

  // 2. Run SessionStart hook in Antigravity mode when already installed & on PATH -> quiet `{}` fast-path
  const fastHookEnv = {
    ...hookEnv,
    PATH: `${join(homeDir, '.local', 'bin')}${delimiter}/usr/bin${delimiter}/bin`,
    SBX_RELEASE_BASE_URL: 'http://127.0.0.1:1',
  };
  const agyHookRun = await spawnAsync(
    process.execPath,
    [ensureScript, '--hook', '--harness', 'antigravity'],
    { env: fastHookEnv },
  );
  assert.equal(agyHookRun.status, 0, agyHookRun.stderr);
  assert.equal(agyHookRun.stdout.trim(), '{}');

  // 3. Remove binary and verify scripts/sbx-launch.mts auto-provisions before running `sbx --version`
  await rm(join(homeDir, '.local', 'bin', 'sbx'));
  const launcherRun = await spawnAsync(
    process.execPath,
    [launchScript, '--version'],
    { env: hookEnv },
  );
  assert.equal(launcherRun.status, 0, launcherRun.stderr);
  assert.equal(launcherRun.stdout.trim(), `sbx ${expectedVersion}`);
});

void test('missing, unavailable and malformed assets leave an existing executable untouched', async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'sbx-offline-')));
  t.after(() => rm(home, {recursive: true, force: true}));
  const bin = join(home, 'bin');
  const path = join(bin, 'sbx');
  await mkdir(bin);
  const original = syntheticSbxBinary('1.0.0');
  await writeFile(path, original, {mode: 0o755});
  const options = {
    env: {HOME: home, SBX_INSTALL_DIR: bin, PATH: bin, SBX_NO_SHELL_RC: '1', XDG_DATA_HOME: join(home, 'data')},
    expectedVersion: '2.0.0', releaseBaseUrl: 'https://fixture.invalid', platform: 'linux', arch: 'amd64',
  };
  const invalid = '#!/bin/sh\nexit 1\n';
  const digest = createHash('sha256').update(invalid).digest('hex');
  for (const code of ['ASSET_NOT_FOUND', 'DOWNLOAD_FAILED', 'CHECKSUM_MISSING', 'SIGNATURE_MISSING',
    'ARCHIVE_EXTRACT_FAILED', 'BINARY_SMOKE_FAILED', 'PROVISION_FAILED']) {
    const name = 'sbx-2.0.0-linux-amd64' + (code === 'ARCHIVE_EXTRACT_FAILED' ? '.tar.gz' : '');
    const outcome = await ensureSbx({...options, publicKeyPem: code === 'SIGNATURE_MISSING' ? 'fixture' : undefined,
      async fetchImpl(url) {
        if (code === 'DOWNLOAD_FAILED') return new Response(null, {status: 503});
        if (code === 'PROVISION_FAILED') throw new Error('offline');
        if (code !== 'ASSET_NOT_FOUND' && url.endsWith('/' + name)) return new Response(invalid);
        if (url.endsWith('/' + name + '.sha256')) return new Response(code === 'CHECKSUM_MISSING' ? 'bad' : digest);
        return new Response(null, {status: 404});
      }});
    if (outcome.ok) assert.fail(code);
    assert.equal(outcome.code, code);
    assert.equal(await readFile(path, 'utf8'), original);
  }
  const binary = syntheticSbxBinary('2.0.0');
  const result = await ensureSbx({...options, async fetchImpl(url) {
    if (url.endsWith('/sbx-linux-amd64')) return new Response(binary);
    if (url.endsWith('/sbx-linux-amd64.sha256')) return new Response(createHash('sha256').update(binary).digest('hex'));
    return new Response(null, {status: 404});
  }});
  if (!result.ok) assert.fail(result.message);
  assert.equal(result.installedFormat, 'standalone-binary');
  assert.equal(result.status, 'updated');
  assert.equal(await readFile(path, 'utf8'), binary);
  const newer = await ensureSbx({...options, expectedVersion: '1.9.9', allowNewer: true, fetchImpl: async () => assert.fail('unexpected fetch')});
  if (!newer.ok) assert.fail(newer.message);
  assert.equal(newer.status, 'already-installed');
});
