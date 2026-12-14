import assert from 'node:assert/strict';
import { mkdtemp, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, {type TestContext} from 'node:test';
import { compilePlan } from '../src/plan/compiler.ts';
import type { Listener, Workload } from '../src/plan/contracts.ts';
import { fixtureFields, listenerTLS, loadFixture, privateOutput } from '../src/run/exports.ts';
import { present } from './json.mts';

async function root(t: TestContext): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(),'sbx-output-')));
  t.after(() => rm(dir,{recursive:true,force:true}));
  return dir;
}

async function producer(tree: string): Promise<Workload> {
  const outputs = Object.fromEntries(['port','url','file','number','boolean','string'].map(type =>
    [type,{type,from:'$'+'{fixture.'+type+'}'}]));
  await writeFile(join(tree,'sandbox.yaml'), JSON.stringify({apiVersion:'sandbox/v1alpha1',source:{kind:'overlay'},
    services:{app:{run:'native',workload:{},argv:[process.execPath,'app.cjs'],outputs}}}));
  return present((await compilePlan({tree})).workloads[0]);
}

const fields = {port:65535,url:'https://localhost',file:'item',number:-1,boolean:false,string:''};
void test('private fixture output loads only declared fields and preserves scalar types',async t => {
  const tree = await root(t);
  const workload = await producer(tree);
  assert.equal(fixtureFields(workload).length,6);
  const out = await privateOutput(tree,'fixture');
  assert.equal((await stat(out.directory)).mode & 0o777,0o700);
  const item = join(out.directory,'item');
  await writeFile(item,'file');
  const signal = AbortSignal.timeout(5000);
  const loading = loadFixture(out,workload,signal,signal);
  await new Promise<void>(resolve => setTimeout(resolve,80));
  await writeFile(out.file+'.pending',JSON.stringify({...fields,extra:'ignored'}));
  await rename(out.file+'.pending',out.file);
  assert.deepEqual(await loading,{...fields,file:item});
});

void test('invalid fixture documents yield a located error without disclosing values',async t => {
  const tree = await root(t);
  const workload = await producer(tree);
  const out = await privateOutput(tree,'fixture');
  await writeFile(join(out.directory,'item'),'file');
  const signal = AbortSignal.timeout(5000);
  const load = () => loadFixture(out,workload,signal,signal);
  const failure = {code:'FIXTURE_EXPORT',step:'app',location:workload.location,
    message:'The fixture must publish all declared exports with the expected types.'};
  const changes = [{port:0},{port:1.5},{port:65536},{url:'file:///item'},{url:'not a URL'},
    {url:123},{file:out.file},{file:'../sandbox.yaml'},{boolean:0},{number:'0'},{string:'a\0b'}];
  for (const document of ['null','[]','false','{}','{','x'.repeat(65537),
    ...changes.map(change => JSON.stringify({...fields,...change}))]) {
    await writeFile(out.file,document);
    await assert.rejects(load(),failure);
  }
  await rm(out.file);
  await symlink(join(out.directory,'item'),out.file);
  await assert.rejects(load(),failure);
  await rm(out.file);
  await assert.rejects(loadFixture(out,workload,signal,AbortSignal.abort()),failure);
  const reason = new Error('caller stopped');
  await assert.rejects(loadFixture(out,workload,AbortSignal.abort(reason),AbortSignal.abort()),reason);
});

void test('listener files must be confined and provider output has exactly the three declared fields',async t => {
  const tree = await root(t);
  const out = await privateOutput(tree,'listener');
  const tls = {cert:'cert.txt',key:'key.txt',ca:'ca.txt'};
  const listener: Listener = {id:'web',bind:'127.0.0.1',port:'auto',location:{file:'sandbox.yaml',line:1,column:1},tls:'off'};
  assert.equal(await listenerTLS(listener,tree),undefined);
  for (const [field,file] of Object.entries(tls)) await writeFile(join(out.directory,file),field);
  listener.tls = tls;
  const expected = {cert:'cert',key:'key',ca:'ca'};
  assert.deepEqual(await listenerTLS(listener,out.directory),expected);
  listener.tls = {provider:{argv:[],output:{cert:'file',key:'file',ca:'file'}}};
  await writeFile(out.file,JSON.stringify(tls));
  assert.deepEqual(await listenerTLS(listener,tree,out),expected);
  const failure = {code:'TLS_CONFIG',step:'web'};
  await assert.rejects(listenerTLS(listener,tree),failure);
  for (const data of [{...tls,extra:true},{...tls,key:'../key.txt'},{...tls,cert:'missing'}]) {
    await writeFile(out.file,JSON.stringify(data));
    await assert.rejects(listenerTLS(listener,tree,out),failure);
  }
});
