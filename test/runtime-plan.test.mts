import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, {type TestContext} from 'node:test';
import { DiscoveryError } from '../src/errors.ts';
import { compilePlan } from '../src/plan/compiler.ts';
import type { Plan, PlannedRoute, Reference, Value } from '../src/plan/contracts.ts';
import { matchRouteTarget } from '../src/plan/runtime.ts';

const origin: Reference = {namespace:'listeners',target:'front',field:'origin',path:'listeners.front.origin',
  type:'string',domain:'string',phase:'listener'};
const url = (...parts: (Reference|string)[]): Value => ({kind:'template',type:'string',domain:'string',parts});
function route(target: string | undefined, path: string, kind: 'prefix'|'exact' = 'prefix', listener = 'front'): PlannedRoute {
  return {id:target ?? 'blocked', location:{file:'sandbox.yaml'}, listener, match:{kind,path}, target, ...(!target && {reject:403})};
}

void test('listener checks honor exact and longest segment matches including rejected routes', () => {
  const routes = [route('default','/'),route('private','/api','exact','other'),route('api','/api'),
    route('v2','/api/v2'),route('health','/api/v2/health','exact'),route(undefined,'/api/admin','exact')];
  const cases = new Map([
    ['?empty','default'], ['/api','api'], ['/apix','default'], ['/api/v20','api'], ['/api/v2/status','v2'],
    ['/api/v2/health///?q=1','health'], ['/api/v2/health#up','health'], ['/api/admin',null],
  ]);
  for (const [path,expected] of cases) {
    for (const ordered of [routes,routes.toReversed()]) assert.equal(matchRouteTarget(url(origin,path),ordered),expected,path);
  }
  assert.equal(matchRouteTarget(url(origin,'/none'),[]),null);
  for (const value of [undefined,url('prefix',origin),url(origin,origin),url({...origin,phase:'environment'},'/')]) {
    assert.equal(matchRouteTarget(value,routes),null);
  }
});

const argv = [process.execPath,'server'];
const app = {run:'native', workload:{}, argv};
const services = {api:{...app,endpoint:{port:'auto'}}};
const instance = {listeners:{front:{}}};
const forward = {listener:'front',match:{kind:'exact',path:'/api'},target:'api'};
async function plan(t: TestContext, data: object): Promise<Plan> {
  const tree = await realpath(await mkdtemp(join(tmpdir(),'sbx-route-')));
  t.after(() => rm(tree,{recursive:true,force:true}));
  await writeFile(join(tree,'sandbox.yaml'),JSON.stringify({apiVersion:'sandbox/v1alpha1',source:{kind:'overlay'},
    services,instance,...data}));
  return compilePlan({tree});
}
async function refused(t: TestContext, data: object, code: string, detail: RegExp): Promise<void> {
  await assert.rejects(plan(t,data), (error: unknown) => {
    assert.ok(error instanceof DiscoveryError);
    assert.equal(error.code,code,error.message);
    assert.match(error.message,detail);
    assert.match(error.location?.file ?? '',/sandbox\.yaml$/);
    return true;
  });
}

void test('route declarations diagnose undeclared listeners, ambiguous matches and unsuitable targets', async t => {
  await refused(t,{routes:{a:{...forward,listener:'missing'}}},'INVALID_REFERENCE',/listener/);
  await refused(t,{routes:{a:forward,b:forward}},'ROUTE_CONFLICT',/precedence/);
  await refused(t,{routes:{a:{...forward,stripPrefix:true}}},'INVALID_ROUTE',/incompatible/);
  await refused(t,{routes:{a:{...forward,target:'absent'}}},'INVALID_REFERENCE',/runnable/);
  await refused(t,{services:{api:app},routes:{a:forward}},'INVALID_REFERENCE',/TCP/);
  await refused(t,{profiles:{alternate:{routes:{missing:'api'}}}},'INVALID_REFERENCE',/override/);
});

void test('checks, probes and conditional jobs reject unsupported effects before execution', async t => {
  const check = {method:'POST', url:'${listeners.front.origin}/api'};
  await refused(t,{checks:{post:check}},'INVALID_CHECK',/mutating/);
  await refused(t,{checks:{get:{url:'http://localhost/test'}}},'INVALID_REFERENCE',/managed/);
  await refused(t,{services:{api:{...app,probe:{kind:'tcp'}}}},'INVALID_ATTACHMENT',/TCP/);
  await refused(t,{jobs:{prepare:{argv,stage:'beforeReady',enabledBy:'unknown'}}},'INVALID_REFERENCE',/boolean/);
  const compiled = await plan(t,{routes:{api:forward},checks:{post:{...check,mutating:true}}});
  assert.equal(compiled.checks[0]?.method,'POST');
  assert.equal(compiled.checks[0]?.mutating,true);
});
