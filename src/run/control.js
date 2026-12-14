import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, request } from 'node:http';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { readText } from '../files.ts';
import { RunError } from './errors.ts';
import { loopback, openLoopback } from './gateway.ts';
import { runVersion } from './store.ts';

const validPort = (value) => Number.isInteger(value) && value > 0 && value <= 65535;
const isDigest = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const sign = (key, data) => createHmac('sha256', Buffer.from(key, 'hex')).update(data).digest('hex');
const signed = (key, data, signature) => isDigest(signature) &&
  timingSafeEqual(Buffer.from(sign(key, data), 'hex'), Buffer.from(signature, 'hex'));
// The file keeps the name it had when checks were the only request.
const controlPath = (work) => join(work, 'check-control.json');
// A check proof covers the nonce alone, as it always has. Every other proof also names its request,
// so a proof for one request never passes for another.
const scope = (type, nonce) => (type === 'check' ? nonce : nonce + '\n' + type);
const requestWindow = 15_000;
export const batchTimeout = 60_000;
export const controlRequests = ['check', 'status', 'drain'];

const failure = (code) => new RunError(code, {
  CONTROL_UNAVAILABLE: 'The selected run has no reachable supervisor.',
  CONTROL_IDENTITY: 'The control response did not identify the selected run.',
}[code]);

// Opens the private endpoint of one live supervisor. Each handler answers one request type: it takes the
// request's abort signal and a promise that settles once its reply has left, and returns the reply fields.
export async function openControl(run, signal, handlers) {
  const key = randomBytes(32).toString('hex');
  const used = new Map();
  let active;
  const server = createServer({ requestTimeout: 5_000, headersTimeout: 5_000 }, (req, res) => {
    req.on('error', () => res.destroy());
    const nonce = req.headers['x-sbx-check-nonce'];
    const proof = req.headers['x-sbx-check-proof'];
    const type = typeof req.url === 'string' && /^\/[a-z]{1,16}$/.test(req.url) ? req.url.slice(1) : undefined;
    const now = Date.now();
    if (signal.aborted || req.method !== 'POST' || !type || req.headers.host !== loopback + ':' + bound.port ||
        req.headers.origin || req.headers['transfer-encoding'] || Number(req.headers['content-length'] ?? 0) !== 0 ||
        typeof nonce !== 'string' || !/^\d{13}\.[a-f0-9-]{36}$/.test(nonce) ||
        Math.abs(now - Number(nonce.slice(0, 13))) > requestWindow ||
        !signed(key, 'request\n' + scope(type, nonce), proof)) {
      res.writeHead(404, { connection: 'close' }).end();
      return;
    }
    for (const [past, expires] of used) if (expires < now) used.delete(past);
    const send = (status, result) => {
      if (res.destroyed) return;
      const body = JSON.stringify(result);
      res.writeHead(status, { 'content-type': 'application/json', connection: 'close',
        'x-sbx-check-proof': sign(key, 'response\n' + scope(type, nonce) + '\n' + status + '\n' + body) }).end(body);
    };
    const checking = type === 'check';
    if (!Object.hasOwn(handlers, type)) {
      send(400, { code: 'CONTROL_REQUEST' });
      return;
    }
    // One check batch runs at a time. Status and drain are answered while a batch runs.
    if (checking && active || used.has(nonce) || used.size >= 256) {
      send(409, { code: checking ? 'CHECK_BUSY' : 'CONTROL_BUSY' });
      return;
    }
    used.set(nonce, Number(nonce.slice(0, 13)) + requestWindow);
    if (checking) req.socket.setTimeout(0);
    const disconnect = new AbortController();
    const replied = new Promise((resolve) => res.once('close', resolve));
    res.once('close', () => disconnect.abort());
    const deadline = AbortSignal.any([signal, disconnect.signal, AbortSignal.timeout(batchTimeout)]);
    const answer = Promise.resolve().then(() => handlers[type](deadline, replied)).then(
      (fields) => send(200, { version: runVersion, id: run.id, generation: run.generation, ...fields }),
      (error) => send(error.code === 'CHECK_APPROVAL' ? 403 : 503,
        { code: error.code === 'CHECK_APPROVAL' ? error.code : checking ? 'CHECK_UNAVAILABLE' : 'CONTROL_UNAVAILABLE' }),
    );
    if (checking) active = answer.finally(() => { active = undefined; });
  });
  server.setTimeout(5_000, (socket) => socket.destroy());
  const bound = await openLoopback(server);
  try {
    await writeFile(controlPath(run.workPath), JSON.stringify({ key, port: bound.port, generation: run.generation }),
      { mode: 0o600, flag: 'wx' });
  } catch (error) {
    await bound.close();
    throw error;
  }
  return async () => {
    await bound.close();
    await active;
  };
}

export async function readBody(response, limit) {
  let size = 0;
  const chunks = [];
  for await (const chunk of response) {
    size += chunk.length;
    if (size > limit) throw new RunError('CHECK_BODY_LIMIT', 'The response exceeds the check body limit.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function receive(send, options, consume) {
  return new Promise((resolve, reject) => {
    const req = send(options, (res) => {
      res.on('error', reject);
      Promise.resolve().then(() => consume(res)).then(resolve, reject).finally(() => res.destroy());
    });
    req.on('error', reject);
    req.end();
  });
}

// Sends one request to the supervisor of a recorded run and returns its authenticated reply. It fails with
// CONTROL_UNAVAILABLE when no endpoint answers in time, and with CONTROL_IDENTITY when the endpoint or
// its reply is not proven to belong to this run.
export async function callControl(store, run, type, timeoutMs) {
  let info;
  try {
    info = JSON.parse(await readText(controlPath(store.workPath(run.id)), 1024));
  } catch {
    throw failure('CONTROL_UNAVAILABLE');
  }
  if (!isDigest(info?.key) || !validPort(info.port) || info.generation !== run.generation) throw failure('CONTROL_IDENTITY');
  const nonce = Date.now() + '.' + randomUUID();
  try {
    return await receive(request, {
      hostname: loopback, port: info.port, path: '/' + type, method: 'POST', agent: false,
      headers: { 'x-sbx-check-nonce': nonce, 'x-sbx-check-proof': sign(info.key, 'request\n' + scope(type, nonce)) },
      signal: AbortSignal.timeout(timeoutMs),
    }, async (res) => {
      const body = await readBody(res, 64 * 1024);
      const { statusCode } = res;
      const proven = 'response\n' + scope(type, nonce) + '\n' + statusCode + '\n' + body;
      if (!signed(info.key, proven, res.headers['x-sbx-check-proof'])) throw failure('CONTROL_IDENTITY');
      const result = JSON.parse(body);
      const { version, id, generation } = result ?? {};
      if (statusCode === 200 && (version !== runVersion || id !== run.id || generation !== run.generation)) {
        throw failure('CONTROL_IDENTITY');
      }
      return { statusCode, result };
    });
  } catch (error) {
    throw error.code === 'CONTROL_IDENTITY' ? error : failure('CONTROL_UNAVAILABLE');
  }
}
