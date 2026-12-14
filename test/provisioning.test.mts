import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildReleaseCandidates, compareSemver, detectHarnessKind, formatHookEnvelope, parseChecksumForAsset,
  resolveExpectedVersion, resolvePlatformTarget, runEnsureCli, type HarnessKind, type ProvisionOutcome,
} from '../scripts/ensure-sbx.mts';

void test('version precedence handles numeric prereleases, hyphens and ignored build metadata', () => {
  const ordered = ['1.0.0-1', '1.0.0-alpha', '1.0.0-alpha.2', '1.0.0-alpha.10', '1.0.0-alpha.a',
    '1.0.0-alpha-z', '1.0.0', '1.0.1', '1.10.0', '2.0.0'];
  for (const [i, a] of ordered.entries()) {
    for (const [j, b] of ordered.entries()) assert.equal(compareSemver(a, b), Math.sign(i - j), a + ' and ' + b);
    assert.equal(compareSemver(a + '+build.2', a + '+build.1'), 0);
  }
  assert.equal(resolveExpectedVersion({expectedVersion: ' v1.0.0 ', env: {SBX_EXPECTED_VERSION: 'v2'}}), '1.0.0');
  assert.equal(resolveExpectedVersion({env: {SBX_EXPECTED_VERSION: 'v1.2.3'}}), '1.2.3');
});

void test('canonical release aliases preserve the package fallback and match only the requested checksum', () => {
  for (const os of ['darwin', 'linux']) for (const arch of ['arm64','aarch64','amd64','x64','x86_64']) {
    const target = resolvePlatformTarget(os, arch);
    assert.equal(target.os, os);
    assert.ok(target.archAliases.includes(arch));
    const candidates = buildReleaseCandidates('1.2.3', target);
    assert.equal(candidates.at(-1)?.assetName, 'ryanhelms-sbx-1.2.3.tgz');
    assert.ok(candidates.some(row => row.assetName === 'sbx-' + os + '-' + arch));
  }
  assert.throws(() => resolvePlatformTarget('win32','x64'), {code: 'UNSUPPORTED_PLATFORM'});
  assert.throws(() => resolvePlatformTarget('linux','mips'), {code: 'UNSUPPORTED_ARCH'});
  const digest = 'ABCDEF12'.repeat(8);
  assert.equal(parseChecksumForAsset('# entries\n' + digest + ' *dir/app', 'app'), digest.toLowerCase());
  assert.equal(parseChecksumForAsset(digest + ' *dir/other', 'app'), null);
  assert.equal(parseChecksumForAsset(digest, 'app'), digest.toLowerCase());
  assert.equal(parseChecksumForAsset('wrong', 'app'), null);
});

void test('failed provisioning reports the expected hook envelope for each host', () => {
  const failure: ProvisionOutcome = {ok:false, code:'UNAVAILABLE', message:'offline', expectedVersion:'1.2.3'};
  const hosts: [HarnessKind, NodeJS.ProcessEnv][] = [['cli', {}], ['claude',{CLAUDE_PLUGIN_ROOT:'/fixture'}],
    ['cursor',{CURSOR_TRACE_ID:'fixture'}], ['codex',{CODEX_HOME:'/fixture'}], ['antigravity',{ANTIGRAVITY_PLUGIN_ROOT:'/fixture'}]];
  for (const [host, env] of hosts) {
    assert.equal(detectHarnessKind(null, env), host);
    assert.equal(detectHarnessKind(host, {}), host);
    const message = formatHookEnvelope(failure, host);
    assert.match(message, /UNAVAILABLE/);
    if (host === 'antigravity') assert.match(message, /injectSteps/);
    else if (host === 'cli') assert.match(message, /^\[sbx\]/);
    else assert.match(message, /SessionStart/);
  }
});

void test('provisioning help and invalid arguments never start installation', async () => {
  let out = '';
  let err = '';
  const io = { env: {}, stdout(text: string): void { out += text; }, stderr(text: string): void { err += text; } };
  assert.equal(await runEnsureCli(['--unknown'], io), 2);
  assert.match(err, /Unknown option/);
  assert.equal(out, '');
  assert.equal(await runEnsureCli(['--json','--force','--quiet','--no-shell-rc','--hook','--harness','cli',
    '--data-dir','data','--install-dir','bin','--expected-version','1.2.3','--release-base-url','offline','-h'], io), 0);
  assert.match(out, /Usage:/);
});
