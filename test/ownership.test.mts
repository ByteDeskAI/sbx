import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { endianness, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  darwinListenerPids, evidenceSource, evidenceSources, linuxListenerInodes, linuxOwnership, listenerVerifier,
} from '../src/run/ownership.ts';

void test('Linux listener tables retain all loopback, wildcard and mapped sockets', () => {
  const port = 53147;
  const endpoint = (address: string, number: number) => {
    const bytes = Buffer.from(address, 'hex');
    if (endianness() === 'LE') bytes.swap32();
    return bytes.toString('hex') + ':' + number.toString(16).toUpperCase().padStart(4, '0');
  };
  const table = (rows: [string,string,number?,string?][]) => [
    '  sl  local_address rem_address st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode',
    ...rows.map(([address, inode, number = port, state = '0A'], i) =>
      `${i}: ${endpoint(address, number)} ${'0'.repeat(address.length)}:0000 ${state} 0:0 0:0 0 1000 0 ${inode}`),
  ].join('\n');

  assert.deepEqual(linuxListenerInodes(table([
    ['7f000001', '10'], ['7f000001', '11'], ['00000000', '12'],
    ['7f000002', '13'], ['7f000001', '14', port, '01'], ['7f000001', '15', port + 1],
  ]), port, false), ['10', '11', '12']);
  assert.deepEqual(linuxListenerInodes(table([
    ['00000000000000000000000000000000', '20'],
    ['00000000000000000000ffff7f000001', '21'],
    ['00000000000000000000000000000001', '22'],
    ['00000000000000000000ffff7f000002', '23'],
  ]), port, true), ['20', '21']);
  assert.throws(() => linuxListenerInodes(table([['7f000001', '0']]), port, false));
  assert.throws(() => linuxListenerInodes('', port, false));
});

void test('Linux ownership resolves listener inodes to the guarded group and rechecks every socket', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'workbench-proc-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const guard = 100;
  const monitor = 99;
  const pid = 101;
  const child = 102;
  const address = endianness() === 'LE' ? '0100007F' : '7F000001';
  const header = '  sl  local_address rem_address st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode\n';
  const row = (address: string, inode: number) => `0: ${address}:CF9B ${'0'.repeat(address.length)}:0000 0A 0:0 0:0 0 1000 0 ${inode}\n`;
  async function task(id: number, parent: number, group: number): Promise<void> {
    await mkdir(join(directory, String(id), 'fd'), { recursive: true });
    await writeFile(join(directory, String(id), 'stat'),
      `${id} (node ) worker) S ${parent} ${group} ${group} ${'0 '.repeat(15)}1234 0\n`);
  }
  await mkdir(join(directory, 'net'));
  const tcp4 = join(directory, 'net', 'tcp');
  const tcp6 = join(directory, 'net', 'tcp6');
  await writeFile(tcp4, header + row(address, 10));
  await writeFile(tcp6, header);
  await task(guard, monitor, guard);
  await task(pid, guard, guard);
  await task(child, pid, guard);
  await task(105, 1, 105);
  await symlink('socket:[10]', join(directory, String(child), 'fd', '3'));
  await symlink('socket:[11]', join(directory, '105', 'fd', '3'));

  const candidates = new Set<number>();
  const verify = () => linuxOwnership({ guard, monitor, pid }, 53147, AbortSignal.timeout(2_000), candidates, directory);
  assert.equal(await verify(), true);
  assert.deepEqual([...candidates], [child]);
  assert.equal(await verify(), true);
  const fs = (await import('node:fs/promises')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  const { readlink } = fs;
  const descriptor = join(directory, String(child), 'fd', '3');
  let race = '';
  const mock = t.mock.method(fs, 'readlink', async (path: string) => {
    if (path === descriptor) {
      if (race === 'missing') throw Object.assign(new Error('gone'), { code: 'ENOENT' });
      if (race === 'error') throw new Error('descriptor lost');
      if (race === 'member') await task(child, 1, 999);
      if (race === 'guard') await task(guard, 1, guard);
    }
    return readlink(path);
  });
  syncBuiltinESMExports();
  try {
    race = 'missing';
    assert.equal(await verify(), false);
    race = 'error';
    await assert.rejects(verify, /descriptor lost/);
    race = 'member';
    assert.equal(await verify(), false);
    await task(child, pid, guard);
    race = 'guard';
    await assert.rejects(verify, /Incomplete/);
    await task(guard, monitor, guard);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  await writeFile(tcp4, header + row(address, 10) + row(address, 11));
  assert.equal(await verify(), false);
  await writeFile(tcp4, header + row(address, 10));
  await writeFile(tcp6, header + row('0'.repeat(32), 11));
  assert.equal(await verify(), false);
  await writeFile(tcp6, header);
  await writeFile(tcp4, header);
  assert.equal(await verify(), false);
  await writeFile(tcp4, header + row(address, 10));
  candidates.add(999);
  await rm(join(directory,String(child),'fd'),{recursive:true});
  assert.equal(await verify(),false);
  await task(guard,1,guard);
  await assert.rejects(verify,/Incomplete/);
  const stat = join(directory, String(guard), 'stat');
  await writeFile(stat,'invalid');
  await assert.rejects(verify,/Incomplete/);
  await writeFile(stat,'x'.repeat(4097));
  await assert.rejects(verify,/Incomplete/);
  await rm(stat);
  await assert.rejects(verify,/Incomplete/);
  await rm(tcp6);
  await assert.rejects(verify, { code: 'ENOENT' });
});

void test('macOS listener snapshots cover both address families and preserve every eligible socket', () => {
  assert.deepEqual(darwinListenerPids(`,state,
dial.102,,
tcp4 127.0.0.1:53147<->*:*,Listen,
tcp4 127.0.0.1:53147<->*:*,Listen,
foreign.103,,
tcp4 *.53147<->*.*,Listen,
tcp6 *.53147<->*.*,Listen,
tcp6 [::ffff:127.0.0.1]:53147<->*:*,Listen,
tcp6 ::1.53147<->*.*,Listen,
tcp4 127.0.0.1:53148<->*:*,Listen,
tcp4 127.0.0.1:53147<->127.0.0.1:53149,Established,
`, 53147), [102, 102, 103, 103, 103]);
  assert.throws(() => darwinListenerPids(',state,\ntcp4 *.53147<->*.*,Listen,', 53147));
});

void test('a successful observation is reused only within the age the caller allows', async () => {
  let reads = 0;
  let owned = true;
  let at = 0;
  const verify = listenerVerifier(async () => { reads++; return owned; }, () => at);
  const child: Parameters<ReturnType<typeof listenerVerifier>>[0] = { closed: false, guard: 2, pid: 3, identity: { pid: 1 } };
  const signal = AbortSignal.timeout(2_000);
  const observe = async (port: number, maxAge?: number) => [await verify(child, port, signal, maxAge), reads];
  assert.deepEqual(await observe(5, 2_000), [true, 1]);
  at = 1_999;
  assert.deepEqual(await observe(5, 2_000), [true, 1]);
  assert.deepEqual(await observe(5), [true, 2], 'a caller that names no age gets a new observation');
  at = 4_000;
  assert.deepEqual(await observe(5, 2_000), [true, 3]);
  assert.deepEqual(await observe(6, 2_000), [true, 4], 'an observation belongs to one port');
  owned = false;
  assert.deepEqual(await observe(6), [false, 5]);
  assert.deepEqual(await observe(6, 2_000), [false, 6], 'a refusal ends the earlier success');
  owned = true;
  assert.deepEqual(await observe(6), [true, 7]);
  child.result = { code: 1 };
  assert.deepEqual(await observe(6, 2_000), [false, 7]);
});

void test('ownership evidence comes from a registered source for the platform', () => {
  assert.deepEqual(evidenceSources.types(), ['darwin', 'linux']);
  assert.equal(evidenceSource('linux'), linuxOwnership);
  assert.notEqual(evidenceSource('darwin'), linuxOwnership);
  assert.equal(evidenceSource('freebsd'), evidenceSource('darwin'));
  assert.throws(() => evidenceSources.get('windows'), { code: 'PROVIDER_UNKNOWN' });
});

void test('overlapping listener requests share evidence only for the same port', async () => {
  const reads: number[] = [];
  const verify = listenerVerifier(async (_handle, port) => {
    reads.push(port);
    return port === 1234;
  });
  const child: Parameters<ReturnType<typeof listenerVerifier>>[0] = { closed: false, guard: 2, pid: 3, identity: { pid: 1 } };
  const signal = AbortSignal.timeout(2000);
  assert.deepEqual(await Promise.all([1234, 1235, 1234].map((port) => verify(child, port, signal))),
    [true, false, true]);
  assert.deepEqual(reads, [1234, 1235]);
});

void test('listener snapshots reject unparseable rows and excessive evidence', () => {
  const prefix = ',state,\napp.42,,\n';
  for (const row of ['bad,Listen,','tcp4 broken,Listen,','tcp6 []:80<->*:*,Listen,',
    'tcp4 name:80<->*:*,Listen,','tcp4 *:80<->*:*,Listen,\n'.repeat(257)]) {
    assert.throws(() => darwinListenerPids(prefix+row,80), /Incomplete/);
  }
  assert.throws(() => darwinListenerPids('',80), /Incomplete/);
  assert.deepEqual(darwinListenerPids(prefix+'tcp4 192.0.2.1:80<->*:*,Listen,',80),[]);
  const header = 'sl local_address remote_address st\n';
  for (const row of ['0: ABC','0: 00000000:XXXX 0 0A','0: 00000000:0050 0 XX']) {
    assert.throws(() => linuxListenerInodes(header+row,80,false),/Incomplete/);
  }
});

void test('aborted observers and failed evidence refreshes cannot confirm a listener', async () => {
  const child = {closed:false,guard:2,pid:3,identity:{pid:1}};
  const signal = AbortSignal.timeout(2000);
  const controller = new AbortController();
  let calls = 0;
  const verify = listenerVerifier(() => {
    calls++;
    if (calls === 2) return Promise.reject(new Error('no evidence'));
    return Promise.resolve(true);
  }, () => 0);
  const owner = verify(child,80,signal);
  const shared = verify(child,80,controller.signal);
  controller.abort();
  assert.equal(await owner,true);
  assert.equal(await shared,false);
  await assert.rejects(verify(child,80,signal),/no evidence/);
  assert.equal(await verify(child,80,signal,1000),true);
  assert.equal(calls,3);
  assert.equal(await verify(child,80,controller.signal,1000),false);
});
