import type { CheckHost, CheckResult, HttpCheck, Reference, Summary } from '../checks/contracts.ts';
import type { IncomingMessage } from 'node:http';
import { Ajv } from 'ajv';
import { addAbortListener } from 'node:events';
import { request } from 'node:http';
import { request as secureRequest } from 'node:https';
import { DiscoveryError } from '../errors.ts';
import { openRunStore } from '../store/index.js';
import { batchTimeout, callControl, readBody, receive } from './control.js';
import { RunError } from './errors.ts';
import { errorHeader, generationHeader, requestOptions, runHeader } from './gateway.ts';
import { ownershipCode } from './ownership.js';
import { scopedTree, selectRun } from './store.js';
import { checkReferences as references } from '../checks/references.ts';

const maxBody = 1024 * 1024;

interface Selection { store?: string; tree?: string; id?: string }
type Judge = (response: { status: number; body: string }) => Promise<string | undefined> | string | undefined;

const schema = new Ajv({ strict: true });
const resultFields = {
  code: { type: 'string' }, exitCode: { type: 'integer', nullable: true },
  actualStatus: { type: 'integer' }, expectedStatus: { type: 'integer' },
};
const validResult = schema.compile<CheckResult>({ type: 'object', properties: resultFields });
const validSummary = schema.compile<Summary>({
  type: 'object', required: ['version', 'id', 'generation', 'checks'],
  properties: {
    version: { const: 1 }, id: { type: 'string' }, generation: { type: 'string' },
    checks: { type: 'array', items: {
      type: 'object', required: ['id', 'kind', 'status'],
      properties: {
        id: { type: 'string' }, kind: { enum: ['argv', 'http'] }, status: { enum: ['passed', 'failed'] },
        ...resultFields,
        location: { type: 'object', required: ['file'], properties: {
          file: { type: 'string' }, line: { type: 'integer' }, column: { type: 'integer' },
        } },
      },
    } },
  },
});

const failures = {
  CHECK_UNAVAILABLE: 'The selected run has no available check supervisor.',
  CHECK_BUSY: 'The selected run is already running its checks.',
  CHECK_IDENTITY: 'The check response did not identify the selected run.',
  CHECK_APPROVAL: 'The run plan or grant changed. Start an approved run to execute checks.',
};
const controlFailure = (code: keyof typeof failures) => new RunError(code, failures[code]);

export async function checkRun({ store: path, tree: input, id: requested }: Selection): Promise<Summary> {
  const tree = await scopedTree(input);
  const store: unknown = await openRunStore(path, { roots: [tree] });
  const run: unknown = await selectRun(store, tree, requested);
  if (!run || typeof run !== 'object' || !('managed' in run) || !('status' in run) ||
      typeof run.status !== 'string') throw controlFailure('CHECK_UNAVAILABLE');
  if (!run.managed || !['ready', 'degraded', 'unknown'].includes(run.status)) throw controlFailure('CHECK_UNAVAILABLE');
  let reply: unknown;
  try {
    reply = await callControl(store, run, 'check', batchTimeout + 5_000);
  } catch (error) {
    throw controlFailure(error instanceof Error && 'code' in error && error.code === 'CONTROL_IDENTITY' ? 'CHECK_IDENTITY' : 'CHECK_UNAVAILABLE');
  }
  if (!reply || typeof reply !== 'object' || !('statusCode' in reply)) throw controlFailure('CHECK_UNAVAILABLE');
  if (reply.statusCode === 409) throw controlFailure('CHECK_BUSY');
  if (reply.statusCode === 403) {
    const error = controlFailure('CHECK_APPROVAL');
    throw new DiscoveryError(error.code, error.message);
  }
  if (reply.statusCode !== 200) throw controlFailure('CHECK_UNAVAILABLE');
  if (!('result' in reply) || !validSummary(reply.result)) throw controlFailure('CHECK_IDENTITY');
  return reply.result;
}

// `judge` is the check's runner, when it names one. It sees the status and the body of a response that
// already passed every test the core makes, and returns a failure code or nothing.
export async function httpAssertion(check: HttpCheck, values: CheckHost['values'], getTarget: CheckHost['target'],
  signal: AbortSignal, run: CheckHost['run'], judge?: Judge): Promise<CheckResult> {
  const refs: Reference[] = references(check.url);
  const managed = refs[0];
  signal.throwIfAborted();
  if (!managed) return { code: 'CHECK_IDENTITY' };
  const cancelled = Promise.withResolvers<never>();
  const subscription = addAbortListener(signal, () => cancelled.reject(signal.reason));
  let target: Awaited<ReturnType<CheckHost['target']>>;
  try {
    target = await Promise.race([getTarget(managed), cancelled.promise]);
  } finally {
    subscription[Symbol.dispose]();
  }
  if (!target?.origin) return { code: 'CHECK_UNAVAILABLE' };
  const address = values.value(check.url, check, check.location);
  const suffix = address.slice(target.origin.length);
  if (!address.startsWith(target.origin) || suffix && !/^\/(?![\\/])/.test(suffix) || /[#\\\x00-\x20\x7f]/.test(suffix)) {
    return { code: 'CHECK_IDENTITY' };
  }
  const url = new URL(target.origin);
  if (target.current && !target.current()) return { code: target.failure?.() ?? 'CHECK_IDENTITY' };
  const send = url.protocol === 'https:' ? secureRequest : request;
  const response: unknown = await receive(send, {
    ...requestOptions(url, target), path: suffix || '/', headers: { host: url.host },
    method: check.method ?? 'GET', signal,
  }, async (res: IncomingMessage): Promise<CheckResult> => {
    const identified = managed.phase === 'listener'
      ? res.headers[runHeader] === run.id && res.headers[generationHeader] === run.generation
      : target.current?.();
    if (!identified) return { code: target.failure?.() ?? 'CHECK_IDENTITY' };
    if (managed.phase === 'listener' && res.statusCode === 503 && res.headers[errorHeader] === ownershipCode) {
      return { code: ownershipCode };
    }
    const actualStatus = res.statusCode;
    if (actualStatus === undefined) return { code: 'CHECK_UNAVAILABLE' };
    const expectedStatus = check.status ?? 200;
    if (actualStatus !== expectedStatus) return { code: 'CHECK_STATUS', actualStatus, expectedStatus };
    const body = check.bodyIncludes !== undefined || judge ? await readBody(res, maxBody) : '';
    if (check.bodyIncludes !== undefined && !body.includes(check.bodyIncludes)) {
      return { code: 'CHECK_BODY', actualStatus, expectedStatus };
    }
    if (target.current && !target.current()) return { code: target.failure?.() ?? 'CHECK_IDENTITY' };
    const code = await judge?.({ status: actualStatus, body });
    if (code) return { code, actualStatus, expectedStatus };
    return { actualStatus, expectedStatus };
  });
  if (!validResult(response)) throw controlFailure('CHECK_UNAVAILABLE');
  return response;
}
