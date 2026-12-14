import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { compilePlan } from '../src/plan/compiler.ts';
import { withBuildLock } from '../src/run/builds.ts';
import { prepareRuntime } from '../src/run/preflight.ts';
import { buildBatch, reload, signatures } from '../src/run/stages/builds.ts';
import { createContext } from '../src/run/stages/context.ts';
import { inertRun } from './fixtures/inert-run.ts';
import { present } from './json.mts';

async function fixture(t: TestContext) {
  const tree = await realpath(await mkdtemp(join(tmpdir(), 'sbx-batch-')));
  t.after(() => rm(tree, {recursive:true,force:true}));
  await mkdir(join(tree,'tmp'));
  const input = join(tree,'input');
  const output = join(tree,'output');
  await writeFile(input,'first');
  await writeFile(output,'prior');
  const argv = [process.execPath,'tool'];
  await writeFile(join(tree,'sandbox.yaml'), JSON.stringify({
    apiVersion:'sandbox/v1alpha1', source:{kind:'overlay'},
    services:{app:{run:'native', workload:{}, argv, watch:['watched']}},
    jobs:{make:{argv, stage:'build', inputs:['input'], outputs:['output'], consumers:['app']}},
  }));
  const plan = await compilePlan({tree});
  const path = await realpath(process.execPath);
  const executables = ['make','app'].map(id => ({id, phase:'native', path, device:'1', inode:'1', owner:1, sha256:'a'.repeat(64)}));
  const prepared = prepareRuntime(plan,executables);
  const events: object[] = [];
  const run = inertRun(() => assert.fail('unexpected journal mutation'), {
    workPath:tree, async update() {}, async retireProcess() {},
    emit:(type,fields) => events.push({type,...fields}),
  });
  const control = {now:1000, exit:0, edits:0, starts:0};
  const ctx = createContext({plan,run,prepared,executables,plugins:{},imageGrants:[],
    log:{full:false,append(){},close(){}}}, {tree}, {grantStore:tree}, {clock:()=>control.now}, {
      async inspect(){return null;}, async stop(){}, async forget(){},
      async start(_journal, command) {
        control.starts++;
        const stage = present(command.env['SBX_BUILD_STAGE']);
        await writeFile(join(stage,'output'),await readFile(input));
        if (control.edits-- > 0) await writeFile(input,'edited');
        return {child:new ChildProcess(), identity:{pid:123,start:'fake'},closed:true,
          exit:Promise.resolve({code:control.exit,signal:null}),drained:Promise.resolve()};
      },
    }, async () => true);
  const {buildsNow, watchesNow} = await signatures(ctx);
  const build = (initial = false) => buildBatch(ctx,new Set(['make']),buildsNow,initial);
  return {ctx,build,control,events,tree,output,buildsNow,watchesNow};
}

void test('a mid-build edit discards the staged result and publishes one stable generation', async t => {
  const {ctx,build,control,output,events} = await fixture(t);
  control.edits = 1;
  ctx.failedBuilds.add('make');
  await build();
  assert.equal(control.starts,2);
  assert.equal(await readFile(output,'utf8'),'edited');
  assert.equal(ctx.buildGeneration,1);
  assert.deepEqual(ctx.lastBuild,(await signatures(ctx)).buildsNow);
  assert.deepEqual([...ctx.pendingRestarts],['app']);
  assert.equal(ctx.failedBuilds.size,0);
  assert.deepEqual(events.at(-1),{type:'build',phase:'finish',builds:['make'],outcome:'succeeded',buildGeneration:1});
});

void test('a failed build keeps the previous output and blocks its initial consumer', async t => {
  const {ctx,build,control,output} = await fixture(t);
  control.exit = 4;
  present(ctx.jobs.get('make')).onFailure = 'warn';
  await assert.rejects(build(true),{code:'DEPENDENCY_FAILED'});
  assert.equal(ctx.buildFailure?.code,'BUILD_FAILED');
  assert.equal(ctx.jobStates.get('make')?.status,'warned');
  assert.equal(ctx.buildGeneration,0);
  assert.equal(await readFile(output,'utf8'),'prior');
  assert.deepEqual([...ctx.failedBuilds],['make']);
  control.exit = 0;
  await build(true);
  assert.equal(ctx.buildFailure,undefined);
  assert.equal(ctx.pendingRestarts.size,0);
  assert.equal(await readFile(output,'utf8'),'first');
});

void test('lock contention leaves signatures retryable and cancellation never starts a process', async t => {
  const {ctx,build,tree,control} = await fixture(t);
  await withBuildLock(tree,async () => {
    await assert.rejects(build(true),{code:'BUILD_BUSY'});
    await build();
    assert.equal(ctx.buildFailure?.code,'BUILD_BUSY');
    assert.equal(ctx.lastBuild.size,0);
  });
  ctx.cancel.abort(new Error('stopped'));
  await assert.rejects(build(),/stopped/);
  assert.equal(control.starts,0);
});

void test('a watch change restarts the debounce clock and reverting it cancels the reload', async t => {
  const {ctx,tree,control,buildsNow,watchesNow} = await fixture(t);
  ctx.lastBuild = buildsNow;
  ctx.lastWatch = watchesNow;
  const file = join(tree,'watched');
  await writeFile(file,'a');
  await reload(ctx);
  assert.equal(ctx.pendingBuild?.at,1000);
  control.now += 100;
  await reload(ctx);
  assert.equal(ctx.pendingBuild?.at,1000);
  await writeFile(file,'b');
  await reload(ctx);
  assert.equal(ctx.pendingBuild?.at,1100);
  await rm(file);
  await reload(ctx);
  assert.equal(ctx.pendingBuild,undefined);
  assert.equal(control.starts,0);
});
