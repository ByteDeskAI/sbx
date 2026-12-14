import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { registered, type Descriptor } from '../src/spi/registration.ts';
import { decodeResponse } from '../src/spi/wire.ts';
import {
  contractBindEnvName, invokeExecTransport, invokeProviderRecord, listContractProviders, parseSemver, resolveOrderedProviders,
  resolveSingletonProvider, resolveSpiHome, satisfiesSemver, type Outcome, type ProviderRecord,
} from '../src/spi/container.ts';

const contract = 'harness-discovery@1';
const base = {contract, id: 'fixture'};
async function directory(t: TestContext): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'sbx-spi-tests-'));
  t.after(() => rm(home, {recursive: true, force: true}));
  return home;
}
function record(descriptor: Descriptor): ProviderRecord {
  return {descriptor, file: 'fixture', contractVersion: '1.0.0', parsedVer: {major: 1, minor: 0, patch: 0, pre: []}};
}
function error(outcome: Outcome, expected: string): void {
  if (outcome.ok) assert.fail('Unexpected success for ' + expected);
  assert.equal(outcome.error.code, expected);
}

void test('SPI ranges respect contract epochs, prerelease ordering and comparator boundaries', () => {
  for (const malformed of [null, '', '0.0', '01.2.3', '1.2.3-01', '1.2.3-x..y']) assert.equal(parseSemver(malformed), null);
  assert.deepEqual(parseSemver('1.0.0-x.1+build'), {major: 1, minor: 0, patch: 0, pre: ['x','1']});
  for (const [version, accepted, refused] of [
    ['0.0.3', ['^0.0.3','>0.0.2','>=0.0.3'], ['^0.0.2','^0.0.4','<0.0.3']],
    ['0.2.3', ['^0.2.0','~0.2.1'], ['^0.1.0','~0.1.2','^0.0.3']],
    ['1.2.3', ['*','1.2.3','=1.2.3','<=1.2.3','<1.3.0','^1.0.0','>1.2.3-alpha'], ['^0.2.3','~0.2.3','>=1.3.0','bad',' ']],
    ['1.2.3-alpha.2', ['>1.2.3-alpha','<1.2.3-alpha.10','<1.2.3-alpha.x','<1.2.3-beta'],
      ['>1.2.3-alpha.2.1','<1.2.3','>1.2.2-alpha','>1.1.3-alpha','>0.2.3-alpha']],
  ] as const) {
    for (const range of accepted) assert.ok(satisfiesSemver(version, range), range);
    for (const range of refused) assert.ok(!satisfiesSemver(version, range), range);
  }
  assert.equal(satisfiesSemver('invalid', '^1.0.0'), false);
});

void test('SPI registration rejects malformed transport, routing and eligibility fields', () => {
  assert.ok(registered({...base, transports: {exec: {command: '/tool', args: ['a'], timeoutMs: 250}},
    opRouting: {detect: ['hybrid','static','state','exec']}}, contract));
  for (const invalid of [
    {id: ''}, {id: 1}, {contract: 'other'}, {enabled: 1}, {priority: 'first'}, {features: [1]}, {transport: 'other'},
    {opRouting: null}, {opRouting: []}, {opRouting: {detect: 'exec'}}, {opRouting: {detect: ['other']}},
    {exec: null}, {exec: {}}, {exec: {command: 1}}, {exec: {command: '/tool', args: [1]}},
    {exec: {command: '/tool', timeoutMs: '1'}}, {state: null}, {state: {}}, {state: {registryFile: 3}},
    {state: {registryFile: 'state', harnessesDir: 1}}, {state: {registryFile: 'state', maxStalenessMs: false}},
    {transports: []}, {static: []}, {static: null}, {contractVersion: 0},
  ]) assert.equal(registered({...base, ...invalid}, contract), false, JSON.stringify(invalid));
});

void test('SPI selection filters before applying preferences, bindings and priority', async t => {
  const root = await directory(t);
  const env = {HARNESS_SPI_HOME: root, XDG_CONFIG_HOME: '/xdg'};
  assert.equal(resolveSpiHome({env}), root);
  assert.equal(resolveSpiHome({env, spiHome: '/override'}), '/override');
  assert.equal(resolveSpiHome({env: {}, configHome: root}), join(root,'harness-spi'));
  assert.equal(resolveSpiHome({env: {HARNESS_SPI_HOME:'relative', XDG_CONFIG_HOME: '/xdg'}}), '/xdg/harness-spi');
  assert.equal(resolveSpiHome({home: root, env: {}}), join(root,'.config/harness-spi'));
  assert.deepEqual(await listContractProviders(root,contract), []);
  const dir = join(root,'contracts',contract,'providers');
  await mkdir(dir, {recursive:true});
  await writeFile(join(dir,'bad.json'), '{');
  await writeFile(join(dir,'ignored.txt'), JSON.stringify(base));
  for (const descriptor of [{id:'a'}, {id:'b'}, {id:'old',contractVersion:'1.1.0'}, {id:'off',enabled:false},
    {id:'wrong',contractVersion:'2.0.0'}, {id:'high',features:['detail'],priority:3}]) {
    await writeFile(join(dir,descriptor.id + '.json'), JSON.stringify({contract, ...descriptor}));
  }
  assert.deepEqual((await resolveOrderedProviders(root,contract)).map(p => p.descriptor.id), ['high','a','b','old']);
  const select = (preferredId?: string) => resolveSingletonProvider(root,contract,{env:{}, preferredId});
  assert.equal((await select('b')).provider?.descriptor.id, 'b');
  assert.equal((await select('off')).provider, null);
  const filtered = await resolveSingletonProvider(root,contract,{env:{}, requiredFeatures:['detail'],contractRange:'1.0.0'});
  assert.deepEqual(filtered.candidates.map(c => c.reason), [undefined,'missing-feature:detail','missing-feature:detail','disabled','version-mismatch']);
  for (const choice of ['off','none','missing','a']) {
    const resolution = await resolveSingletonProvider(root,contract,{env:{[contractBindEnvName(contract)]:choice}});
    assert.equal(resolution.provider?.descriptor.id, choice === 'a' ? 'a' : undefined);
  }
  for (const directive of ['a', {provider:'a'}, {provider:'missing'}]) {
    await writeFile(join(root,'bindings.json'), JSON.stringify({contracts:{[contract]:directive}}));
    assert.equal((await select()).provider?.descriptor.id, typeof directive === 'object' && directive.provider === 'missing' ? 'high' : 'a');
  }
  assert.equal((await resolveSingletonProvider(root,contract,{env:{},requiredFeatures:['absent']})).tier,'fallback');
});

void test('discovery enriches cached state and follows configured fallbacks when it expires', async t => {
  const root = await directory(t);
  const registryFile = join(root,'registry.json');
  const detailFile = join(root,'a.json');
  const state = {registryFile};
  const cached = record({...base,state});
  const invoke = (op: string, params: object = {}) => invokeProviderRecord(cached,op,params);
  error(await invoke('detect'), 'UNSUPPORTED_OP');
  await writeFile(detailFile, JSON.stringify({name:'A'}));
  const harnesses = {a:{configDir:root,detailFile,detected:true},b:null};
  await writeFile(registryFile, JSON.stringify({harnesses}));
  const hits = await invoke('detect');
  assert.ok(hits.ok);
  assert.deepEqual(hits.result,{detectedIds:['a'],harnesses:{a:{...harnesses.a,name:'A'}},updatedAt:null});
  assert.deepEqual(await invoke('resolve-homes'),{ok:true,transport:'state',provider:'fixture',result:{homes:{a:root},updatedAt:null}});
  for (const params of [{}, {id:'missing'}]) assert.deepEqual(await invoke('get-harness', params),
    {ok:true,transport:'state',provider:'fixture',result:{harness:null}});
  error(await invoke('other'), 'UNSUPPORTED_OP');
  await writeFile(registryFile,JSON.stringify({detectedHarnesses:['a',null]}));
  const hybrid = record({...base,transport:'hybrid',state:{...state,harnessesDir:root,maxStalenessMs:10000},exec:{command:'unavailable'}});
  assert.deepEqual(await invokeProviderRecord(hybrid,'get-harness',{id:'a'}),
    {ok:true,provider:'fixture',transport:'state',result:{harness:{name:'A'}}});
  await utimes(registryFile,0,0);
  error(await invokeProviderRecord(hybrid,'detect'),'UNAVAILABLE');
  await rm(registryFile);
  error(await invokeProviderRecord(hybrid,'detect'),'UNAVAILABLE');
  const fallback = record({...base,static:{detect:{ids:[]}},opRouting:{detect:['exec','static']}});
  assert.deepEqual(await invokeProviderRecord(fallback,'detect'),{ok:true,provider:'fixture',transport:'static',result:{ids:[]}});
  error(await invokeProviderRecord(fallback,'detect',{}, {signal:AbortSignal.abort()}),'ABORTED');
});

void test('wire decoding accepts one correlated result or one typed failure', () => {
  const header = {spi:'0.2',id:'request',provider:'fixture'};
  const decode = (value: object | null) => decodeResponse(JSON.stringify(value),'request','fixture');
  const success = {...header,ok:true,result:{}};
  assert.ok(decode(success).ok);
  const reason = {code:'BUSY',message:'busy',retryable:true};
  const failure = {...header,ok:false,error:reason};
  assert.deepEqual(decode(failure), {ok:false,provider:'fixture',transport:'exec',error:reason});
  for (const invalid of [null, {}, {...success,id:'other'}, {...success,spi:'0.1'}, {...success,provider:'other'},
    header, {...success,result:null}, {...success,result:[]}, {...success,result:1}, {...success,error:reason},
    {...failure,result:{}}, {...failure,error:null}, {...failure,error:{...reason,retryable:1}}]) error(decode(invalid),'PROTOCOL');
  for (const raw of ['{','{}\n{}']) error(decodeResponse(raw,'request','fixture'),'PROTOCOL');
});

void test('exec transport bounds size and duration and reports unsuccessful child exits', async () => {
  const invoke = (program: string, signal?: AbortSignal) => invokeExecTransport(
    {...base,exec:{command:process.execPath,args:['-e',program]}},'detect',{}, {signal});
  error(await invoke('',AbortSignal.abort()),'ABORTED');
  error(await invoke('process.exitCode=2'),'UNAVAILABLE');
  error(await invoke('console.log("not JSON")'),'PROTOCOL');
  error(await invoke('process.stdout.write("x".repeat(2100000))'),'LIMIT');
  error(await invokeExecTransport({...base,exec:{command:process.execPath,args:['-e','setInterval(()=>{},1000)'],timeoutMs:250}},'detect',{}),'TIMEOUT');
  const abort = new AbortController();
  const pending = invoke('setInterval(()=>{},1000)',abort.signal);
  const timer = setTimeout(() => abort.abort(), 100);
  try { error(await pending,'ABORTED'); } finally { clearTimeout(timer); }
  const result = await invoke('process.stdin.once("data", data=>{const {spi,id,op}=JSON.parse(data);console.log(JSON.stringify({spi,id,provider:"fixture",ok:true,result:{op}}))})');
  assert.deepEqual(result,{ok:true,provider:'fixture',transport:'exec',result:{op:'detect'}});
});

void test('discovery ignores invalid cached detail and falls through incomplete descriptors', async t => {
  const root = await directory(t);
  const registryFile = join(root, 'registry.json');
  await writeFile(registryFile, JSON.stringify({ detectedIds: ['one', 2], harnesses: { one: { detected: true } } }));
  await writeFile(join(root, 'one.json'), '[]');
  const provider = record({ ...base, state: { registryFile, harnessesDir: root } });
  assert.deepEqual(await invokeProviderRecord(provider, 'detect'), { ok: true, provider: 'fixture', transport: 'state',
    result: { detectedIds: ['one'], harnesses: { one: { detected: true } }, updatedAt: null } });
  error(await invokeProviderRecord(record(base), 'detect'), 'UNAVAILABLE');
  error(await invokeProviderRecord(record({ ...base, transport: 'state' }), 'detect'), 'UNSUPPORTED_OP');
  const exec = { command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], timeoutMs: 0 };
  const controller = new AbortController();
  const outcome = invokeExecTransport({ ...base, exec }, 'detect', {}, { signal: controller.signal });
  controller.abort();
  error(await outcome, 'ABORTED');
});
