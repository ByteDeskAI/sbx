import { addAbortListener } from 'node:events';
import { request } from 'node:http';
import { request as secureRequest } from 'node:https';
import { DiscoveryError } from '../errors.ts';
import { openRunStore } from '../store/index.js';
import { batchTimeout, callControl, readBody, receive } from './control.js';
import { RunError } from './errors.ts';
import { errorHeader, generationHeader, requestOptions, runHeader } from './gateway.js';
import { ownershipCode } from './ownership.js';
import { scopedTree, selectRun } from './store.js';
import { references } from './values.js';

const maxBody = 1024 * 1024;

const controlFailure = (code) => new RunError(code, {
  CHECK_UNAVAILABLE: 'The selected run has no available check supervisor.',
  CHECK_BUSY: 'The selected run is already running its checks.',
  CHECK_IDENTITY: 'The check response did not identify the selected run.',
  CHECK_APPROVAL: 'The run plan or grant changed. Start an approved run to execute checks.',
}[code]);

export async function checkRun({ store: path, tree: input, id: requested }) {
  const tree = await scopedTree(input);
  const store = await openRunStore(path, { roots: [tree] });
  const run = await selectRun(store, tree, requested);
  if (!run.managed || !['ready', 'degraded', 'unknown'].includes(run.status)) throw controlFailure('CHECK_UNAVAILABLE');
  let reply;
  try {
    reply = await callControl(store, run, 'check', batchTimeout + 5_000);
  } catch (error) {
    throw controlFailure(error.code === 'CONTROL_IDENTITY' ? 'CHECK_IDENTITY' : 'CHECK_UNAVAILABLE');
  }
  if (reply.statusCode === 409) throw controlFailure('CHECK_BUSY');
  if (reply.statusCode === 403) {
    const error = controlFailure('CHECK_APPROVAL');
    throw new DiscoveryError(error.code, error.message);
  }
  if (reply.statusCode !== 200) throw controlFailure('CHECK_UNAVAILABLE');
  return reply.result;
}

// `judge` is the check's runner, when it names one. It sees the status and the body of a response that
// already passed every test the core makes, and returns a failure code or nothing.
/** @returns {Promise<import('../checks/index.js').CheckResult>} */
export async function httpAssertion(check, values, getTarget, signal, run, judge) {
  const managed = references(check.url)[0];
  signal.throwIfAborted();
  const cancelled = Promise.withResolvers();
  const subscription = addAbortListener(signal, () => cancelled.reject(signal.reason));
  let target;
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
  return receive(send, {
    ...requestOptions(url, target), path: suffix || '/', headers: { host: url.host },
    method: check.method ?? 'GET', signal,
  }, async (res) => {
    const identified = managed.phase === 'listener'
      ? res.headers[runHeader] === run.id && res.headers[generationHeader] === run.generation
      : target.current();
    if (!identified) return { code: target.failure?.() ?? 'CHECK_IDENTITY' };
    if (managed.phase === 'listener' && res.statusCode === 503 && res.headers[errorHeader] === ownershipCode) {
      return { code: ownershipCode };
    }
    const actualStatus = res.statusCode;
    const expectedStatus = check.status ?? 200;
    if (actualStatus !== expectedStatus) return { code: 'CHECK_STATUS', actualStatus, expectedStatus };
    const body = check.bodyIncludes !== undefined || judge ? await readBody(res, maxBody) : undefined;
    if (check.bodyIncludes !== undefined && !body.includes(check.bodyIncludes)) {
      return { code: 'CHECK_BODY', actualStatus, expectedStatus };
    }
    if (target.current && !target.current()) return { code: target.failure?.() ?? 'CHECK_IDENTITY' };
    const code = await judge?.({ status: actualStatus, body });
    if (code) return { code, actualStatus, expectedStatus };
    return { actualStatus, expectedStatus };
  });
}
