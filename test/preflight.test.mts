import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { compilePlan } from '../src/plan/compiler.ts';
import type { Plan, Value } from '../src/plan/contracts.ts';
import { prepareRuntime } from '../src/run/preflight.ts';
import { present } from './json.mts';

const location = {file:'sandbox.yaml',line:1,column:1};
const node = {path:process.execPath,device:'1',inode:'1',owner:1,sha256:'a'.repeat(64)};
const pin = (id: string, phase = 'native') => ({id,phase,...node});
const pins = [pin('app'),pin('make'),pin('worker')];
const native = {run:'native',workload:{},argv:[process.execPath,'app.cjs']};
async function fixture(t: TestContext, data: object): Promise<Plan> {
  const tree = await realpath(await mkdtemp(join(tmpdir(),'sbx-preflight-')));
  t.after(() => rm(tree,{recursive:true,force:true}));
  await mkdir(join(tree,'src'));
  await writeFile(join(tree,'src','input'),'source');
  await writeFile(join(tree,'sandbox.yaml'),JSON.stringify({
    apiVersion:'sandbox/v1alpha1',source:{kind:'overlay'},...data,
  }));
  return compilePlan({tree});
}

void test('build outputs cannot replace source files, watched paths, configured inputs or environment files', async t => {
  const plan = await fixture(t,{
    services:{app:{...native,watch:['watched']}},
    jobs:{make:{argv:native.argv,stage:'build',inputs:['src/input'],outputs:['out'],consumers:['app']}},
  });
  const build = present(plan.jobs[0]);
  const root = plan.inventory.tree.root;
  const prepared = prepareRuntime(plan,pins);
  assert.deepEqual(prepared.outputs,[join(root,'out')]);
  assert.deepEqual(prepared.builds[0]?.inputs,[join(root,'src/input')]);
  assert.deepEqual([...prepared.watched],['app']);
  plan.inputs['config'] = {type:'file',default:'defaults/app',value:'chosen/app',values:['other/app'],location};
  present(plan.inventory.workloads[0]).environmentFiles.push({path:'env/app',required:true,coverage:'keys',location});
  for (const path of ['sandbox.yaml','src','watched','defaults','chosen','other','env']) {
    build.outputs = [path];
    assert.throws(() => prepareRuntime(plan,pins),/cannot contain/,path);
  }
  for (const outputs of [['.'],['out','out/a'],['out/a','out'],['out','out']]) {
    build.outputs = outputs;
    assert.throws(() => prepareRuntime(plan,pins),/distinct, nonoverlapping/);
  }
  build.outputs = ['src-other'];
  assert.deepEqual(prepareRuntime(plan,pins).outputs,[join(root,'src-other')]);
  build.status = 'conditional';
  assert.throws(() => prepareRuntime(plan,pins),/conditional job input/);
  build.status = 'skipped';
  assert.deepEqual(prepareRuntime(plan,pins).builds,[]);
});

void test('preflight propagates reloads through effective targets and rejects unprobed healthy dependencies', async t => {
  const plan = await fixture(t,{services:{app:native,worker:native}});
  const app = present(plan.workloads.find(row => row.id === 'app'));
  const worker = present(plan.workloads.find(row => row.id === 'worker'));
  worker.watch = ['src'];
  const edge = {target:'alias',effectiveTarget:'worker',condition:'started',restart:false,required:true,location};
  app.dependencies.push(edge);
  const closure = () => prepareRuntime(plan,pins).reloadClosure(['worker']).map(row => row.id);
  assert.deepEqual(closure(),['worker']);
  edge.restart = true;
  assert.deepEqual(closure(),['worker','app']);
  edge.condition = 'healthy';
  assert.throws(closure,/healthy dependency/);
  app.dependencies.length = 0;
  app.references.push({...edge,condition:'started',restart:false});
  assert.deepEqual(closure(),['worker','app']);
  assert.throws(() => prepareRuntime(plan,[]),/Resolve every host executable/);
  app.role = 'job';
  assert.throws(closure,/long-running native workloads/);
});

void test('check and listener preflight enforces resolved executables, input bindings and plan limits', async t => {
  const plan = await fixture(t,{services:{app:native},checks:{verify:{argv:[process.execPath,'check.cjs']}}});
  const check = present(plan.checks[0]);
  assert.throws(() => prepareRuntime(plan,pins),/check executable/);
  const run = () => prepareRuntime(plan,[...pins,pin('verify','check'),pin('web','certificateProvider')]);
  const input: Value = {kind:'reference',namespace:'inputs',path:'inputs.name',phase:'input',field:'name',
    target:undefined,type:'string',domain:'string'};
  check.environment['HOME'] = input;
  assert.throws(run,/runtime-managed/);
  check.environment = {NAME:input};
  assert.throws(run,/default or --input/);
  plan.inputs['name'] = {type:'string',values:[],default:'demo',location};
  assert.doesNotThrow(run);
  const output: Value = {...input,phase:'output' as const,target:'absent',namespace:'services',path:'services.absent.outputs.name'};
  check.environment = {NAME:output};
  assert.throws(run,/live runtime value/);
  check.environment = {};
  plan.checks = Array.from({length:33}, () => check);
  assert.throws(run,/at most 32/);
  plan.checks = [];
  const provider = {argv:[output],output:{cert:'file',key:'file',ca:'file'}} as const;
  const listener = {id:'web',bind:'0.0.0.0',port:'auto',location,tls:{provider:{...provider,argv:[output]}}};
  plan.instance.listeners.push(listener);
  assert.throws(run,/127\.0\.0\.1/);
  listener.bind = '127.0.0.1';
  assert.throws(() => prepareRuntime(plan,pins),/certificate provider through the grant/);
  assert.throws(run,/only reference plan inputs/);
  listener.tls.provider.argv = [input];
  assert.doesNotThrow(run);
});
