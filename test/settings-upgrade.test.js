import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ensureSbx } from '../scripts/ensure-sbx.mts';

const source = fileURLToPath(new URL('../bin/sbx.ts', import.meta.url));
const assets = process.env.SBX_TEST_RELEASE_DIR;
const settings = [
  'spi: {discovery: false}',
  'ai: {default: local}',
  'ai: {harnesses: {local: {type: none}}}',
  'spi: {discovery: false}\nai: {default: local, harnesses: {local: {type: none}}}',
];

/**
 * @typedef {{home:string, env:NodeJS.ProcessEnv, file:string, cli:string,
 *   check:(cli:string, fields:string, valid:boolean) => Promise<void>}} UpgradeFixture
 * @param {import('node:test').TestContext} t
 * @returns {Promise<UpgradeFixture>}
 */
async function fixture(t) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'sbx-upgrade-')));
  t.after(() => rm(home, { recursive: true, force: true }));
  const config = join(home, '.config');
  const tree = join(home, 'empty');
  const bin = join(home, '.local', 'bin');
  await mkdir(join(config, 'sbx'), { recursive: true });
  await mkdir(tree);
  const env = { HOME: home, XDG_CONFIG_HOME: config, PATH: [bin, dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter) };
  const file = join(config, 'sbx', 'config.yaml');
  /** @param {string} cli @param {string} fields @param {boolean} valid @returns {Promise<void>} */
  async function check(cli, fields, valid) {
    const text = 'apiVersion: sbx.config/v1alpha1\n' + fields + '\n';
    await writeFile(file, text);
    const result = spawnSync(cli, ['providers', 'ls'], { env, cwd: tree, encoding: 'utf8', timeout: 15000 });
    assert.ifError(result.error);
    if (valid) {
      assert.equal(result.status, 0, result.stderr);
      assert.ok(Array.isArray(JSON.parse(result.stdout).ports));
    } else {
      assert.equal(result.status, 2);
      assert.equal(JSON.parse(result.stderr).error.code, 'INVALID_SETTINGS');
    }
    assert.equal(await readFile(file, 'utf8'), text);
  }
  return { home, env, file, check, cli: join(bin, 'sbx') };
}

test('source accepts SPI and named harness settings independently and together', async (t) => {
  const { check } = await fixture(t);
  for (const fields of settings) await check(source, fields, true);
});

test('upgrade real alpha.0 to alpha.1 in an isolated home without editing settings', { skip: !assets }, async (t) => {
  if (!assets) return;
  const { home, env, file, check, cli } = await fixture(t);
  /** @param {string} expectedVersion @param {string} digest @returns {Promise<string>} */
  async function install(expectedVersion, digest) {
    const name = 'ryanhelms-sbx-' + expectedVersion + '.tgz';
    const bytes = await readFile(join(assets, name));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), digest);
    const checksum = await readFile(join(assets, name + '.sha256'), 'utf8');
    const result = await ensureSbx({
      env, homeDir: home, expectedVersion, modifyShellRc: false, releaseBaseUrl: 'https://fixture.invalid',
      async fetchImpl(url) {
        if (url === 'https://fixture.invalid/' + name) return new Response(bytes);
        if (url === 'https://fixture.invalid/' + name + '.sha256') return new Response(checksum);
        return new Response(null, { status: 404 });
      },
    });
    assert.ok(result.ok, result.message);
    assert.equal(result.version, expectedVersion);
    return result.status;
  }
  await install('0.1.0-alpha.0', 'bba3d9e711faf8707072240c8b75784aa1c8ee4acac68028a7356a98bd06f25e');
  await check(cli, '', true);
  for (const fields of settings) await check(cli, fields, false);
  const before = await readFile(file);
  assert.equal(await install('0.1.0-alpha.1', '4381b0a18eb11769c735514073d9599580da6521ccb24a0cd50ed1b6d1afc6ae'), 'updated');
  assert.deepEqual(await readFile(file), before);
  for (const fields of settings) await check(cli, fields, true);
});
