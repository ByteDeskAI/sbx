import assert from 'node:assert/strict';
import children from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { promisify } from 'node:util';

void test('macOS evidence requires consistent listener, group and parent observations', async () => {
  const original = Object.getOwnPropertyDescriptor(children, 'execFile');
  assert.ok(original);
  let stderr = '';
  let table = ',state,\nworker.32,,\ntcp4 127.0.0.1:8080<->*:*,Listen,';
  let guard = 'p31\ng31\nR30';
  let sockets = 'p32\ng31\nn127.0.0.1:8080';
  const stub = () => assert.fail('unexpected synchronous invocation');
  Object.defineProperty(stub, promisify.custom, {
    configurable: true, value: async (path: string, args: string[]) => {
      if (path === '/usr/bin/nettop') return { stdout: table, stderr };
      assert.equal(path, '/usr/sbin/lsof');
      if (args.includes('-FpRg')) return { stdout: guard, stderr };
      assert.ok(args.includes('-iTCP:8080'));
      return { stdout: sockets, stderr };
    },
  });
  Object.defineProperty(children, 'execFile', { value: stub, configurable: true });
  syncBuiltinESMExports();
  try {
    const { evidenceSource } = await import('../src/run/ownership.ts');
    const verify = () => evidenceSource('darwin')({ pid: 32, monitor: 30, guard: 31 }, 8080,
      AbortSignal.timeout(3000), new Set());
    assert.ok(await verify());
    for (sockets of ['n*:8080', 'p32\nn*:8080', 'p32\ng31\nninvalid']) await assert.rejects(verify(), /Incomplete/);
    for (sockets of ['p32\ng99\nn*:8080', 'p32\ng31\nn*:8081', 'p32\ng31\nn192.0.2.1:8080']) {
      assert.equal(await verify(), false);
    }
    sockets = 'p32\ng31\nn*:8080';
    table += '\nworker.33,,\ntcp4 *:8080<->*:*,Listen,';
    assert.equal(await verify(), false);
    sockets += '\np33\ng31\nn*:8080';
    assert.ok(await verify());
    guard = 'p31\ng31\nR29';
    await assert.rejects(verify(), /Incomplete/);
    table = ',state,\nunknown,,';
    assert.equal(await verify(), false);
    stderr = 'partial output';
    await assert.rejects(verify(), /Incomplete/);
  } finally {
    Object.defineProperty(children, 'execFile', original);
    syncBuiltinESMExports();
  }
});
