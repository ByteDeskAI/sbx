import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  compareSemver, detectHarnessKind, discoverInstalledBinaries, ensureLocalBinOnPath,
  ensureSbx, parseChecksumForAsset, probeBinaryVersion, resolveExpectedVersion,
  runEnsureCli, verifyEd25519Signature, verifySha256Digest,
} from '../scripts/ensure-sbx.mts';
import { json, textField } from './json.mts';

function home(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'sbx-installer-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  return dir;
}

void test('installer reads package fallback, honors pins and orders prereleases without numeric truncation', () => {
  const manifest = json(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(resolveExpectedVersion({env:{}}), textField(manifest, 'version'));
  assert.equal(resolveExpectedVersion({env:{SBX_EXPECTED_VERSION:' v1.0.1 '}}), '1.0.1');
  const ordered = ['1.0.0-1','1.0.0-alpha','1.0.0-alpha.1','1.0.0-alpha.10',
    '1.0.0-alpha.9007199254740993','1.0.0-alpha.x','1.0.0-beta','1.0.0','2.0.0'];
  for (const [index, left] of ordered.entries()) {
    for (const [other, right] of ordered.entries()) {
      assert.equal(Math.sign(compareSemver(left, right)), Math.sign(index-other));
    }
  }
  assert.equal(compareSemver('1.0.0+one','1.0.0+two'), 0);
});

void test('discovery de-duplicates overrides and requires working help for pre-version shims', t => {
  const root = home(t);
  const bin = join(root,'bin');
  mkdirSync(bin);
  const binary = join(bin,'sbx');
  const shim = (body: string): void => writeFileSync(binary, '#!/bin/sh\n'+body+'\n', {mode:0o755});
  assert.equal(probeBinaryVersion(binary, {}), null);
  shim(`echo '{"packageVersion":"1.2.3"}'`);
  assert.deepEqual(discoverInstalledBinaries({env:{SBX_BIN:binary, PATH:bin},targetBinPath:binary}),
    [{binaryPath:binary, source:'override', version:'1.2.3'}]);
  shim('# sbx-managed-version: 1.1.1\n[ "$1" = --help ]');
  assert.equal(probeBinaryVersion(binary, {}), '1.1.1');
  shim('# sbx-managed-version: 1.1.1\nexit 1');
  assert.equal(probeBinaryVersion(binary, {}), null);
  shim('[ "$1" = --help ]');
  const pkg = join(root,'package.json');
  for (const value of ['[]','null','{}','{"name":"wrong","version":"1"}','{']) {
    writeFileSync(pkg,value);
    assert.equal(probeBinaryVersion(binary, {}), null);
  }
  writeFileSync(pkg, JSON.stringify({name:'@ryanhelms/sbx',version:'0.1.0-alpha.0'}));
  assert.equal(probeBinaryVersion(binary, {}), '0.1.0-alpha.0');
});

interface Invocation { status: number; out: string; err: string }
void test('installer CLI separates plain, quiet, JSON, and non-blocking hook outcomes', async t => {
  const root = home(t);
  const binary = join(root, 'sbx');
  const env = {HOME:root, PATH:'', SBX_BIN:binary, SBX_OS:'unsupported', SBX_EXPECTED_VERSION:'1.2.3'};
  async function invoke(...args: string[]): Promise<Invocation> {
    let out = '';
    let err = '';
    const status = await runEnsureCli(args, {env, stdout: text => {out += text;}, stderr: text => {err += text;}});
    return {status,out,err};
  }
  assert.match((await invoke('-h')).out, /Usage/);
  assert.equal((await invoke('--unknown')).status, 2);
  assert.match((await invoke()).err,/UNSUPPORTED_PLATFORM/);
  const failure = await invoke('--json');
  assert.equal(failure.status, 1);
  assert.equal(textField(json(failure.out),'code'),'UNSUPPORTED_PLATFORM');
  const hook = await invoke('--hook','--harness','cursor');
  assert.equal(hook.status,0);
  assert.match(textField(json(hook.out),'hookSpecificOutput','additionalContext'),/UNSUPPORTED_PLATFORM/);
  writeFileSync(binary, '#!/bin/sh\necho sbx 1.2.3\n',{mode:0o755});
  assert.equal(textField(json((await invoke('--json')).out),'status'),'already-installed');
  assert.deepEqual(await invoke('--quiet'),{status:0,out:'',err:''});
  assert.match((await invoke()).out,/already installed/);
  for (const harness of ['codex','claude','cursor','antigravity']) {
    assert.equal((await invoke('--hook','--harness',harness)).out.trim(),'{}');
  }
  assert.match((await invoke('--hook','--harness','cli')).out,/ready/);
  assert.equal((await invoke('--force','--install-dir',root,'--data-dir',root,
    '--release-base-url','https://example.invalid','--expected-version','1.2.3','--no-shell-rc')).status,1);
  for (const [key,kind] of Object.entries({ANTIGRAVITY_LS_ADDRESS:'antigravity', CLAUDE_ENV_FILE:'claude',
    CODEX_HOME:'codex', CURSOR_TRACE_ID:'cursor'})) {
    assert.equal(detectHarnessKind(null,{[key]:'set'}),kind);
    assert.equal(detectHarnessKind('cli',{[key]:'set'}),'cli');
  }
  assert.equal(detectHarnessKind(null,{}),'cli');
});

void test('shell fallback and fish updates are idempotent in each isolated home', t => {
  for (const [shell,rc] of Object.entries({zsh:'.zshrc',bash:'.bashrc',sh:'.profile'})) {
    const homeDir = home(t);
    const fish = join(homeDir,'.config','fish');
    mkdirSync(fish,{recursive:true});
    const config = join(fish,'config.fish');
    writeFileSync(config,'# saved');
    const binDir = join(homeDir,'my.bin');
    const options = {homeDir,binDir,modifyShellRc:true,env:{SHELL:'/bin/'+shell}};
    assert.deepEqual(ensureLocalBinOnPath(options).updatedRcFiles,[join(homeDir,rc),config]);
    assert.match(readFileSync(config,'utf8'),/^# saved\nfish_add_path/);
    assert.deepEqual(ensureLocalBinOnPath(options).updatedRcFiles,[]);
  }
});

void test('release verification accepts signed hex and rejects malformed release metadata', () => {
  const data = Buffer.from('checksums');
  const digest = 'AB'.repeat(32);
  assert.equal(parseChecksumForAsset(digest+' *dir/a\n# ignored','a'),digest.toLowerCase());
  assert.equal(parseChecksumForAsset(digest+' *other','a'),null);
  assert.throws(() => verifySha256Digest(data,'bad','a'),/Malformed/);
  const {publicKey,privateKey} = generateKeyPairSync('ed25519');
  const key = publicKey.export({format:'der',type:'spki'}).toString('base64');
  const signature = sign(null,data,privateKey).toString('hex');
  verifyEd25519Signature(data,signature,key,'a');
  assert.throws(() => verifyEd25519Signature(data,' ',key,'a'),/Empty signature/);
  assert.throws(() => verifyEd25519Signature(data,signature,'bad','a'),/Invalid release public key/);
});

void test('provisioning recovers an abandoned lock and releases it after a failed fetch', async t => {
  const root = home(t);
  const lock = join(root,'.provision.lock');
  writeFileSync(lock,'old');
  utimesSync(lock,1,1);
  const outcome = await ensureSbx({env:{HOME:root,PATH:''}, dataDir:root,
    fetchImpl: () => Promise.reject(new Error('fixture unavailable'))});
  assert.equal(outcome.ok,false);
  if (!outcome.ok) assert.match(outcome.message,/fixture unavailable/);
  assert.equal(existsSync(lock),false);
});
