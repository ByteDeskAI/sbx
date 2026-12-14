import type { IncomingMessage, OutgoingHttpHeaders } from 'node:http';
import type { Http2ServerRequest } from 'node:http2';
import type { RequestOptions } from 'node:https';
import { Socket, type Server } from 'node:net';
import type { Duplex, Writable } from 'node:stream';
import type { SourceLocation } from '../errors.ts';
import { once } from 'node:events';
import { createServer, request, STATUS_CODES } from 'node:http';
import { createSecureServer } from 'node:http2';
import { request as secureRequest } from 'node:https';
import { checkServerIdentity, connect } from 'node:tls';
import { RunError } from './errors.ts';
import { ownershipCode } from './ownership.ts';

type Request = IncomingMessage | Http2ServerRequest;
// Common surface of ServerResponse and the HTTP/2 compatibility response.
interface Response extends Writable {
  readonly headersSent: boolean;
  writeHead(status: number, headers: OutgoingHttpHeaders): this;
  flushHeaders(): void;
}
interface Listener { id: string; hostLabel?: string; location: SourceLocation }
interface Route {
  listener: string;
  match: { kind: 'exact' | 'prefix'; path: string };
  stripPrefix?: boolean;
  reject?: number;
  target: string | undefined;
  websocket?: boolean;
}
interface Run { id: string; generation: string }
type Decision = { status: number; invalid?: boolean } | { route: Route; path: string };
interface Target {
  origin?: string;
  port: number;
  current(): boolean;
  failure(): string | undefined;
}
type ResolveTarget = (target: string) => Promise<Target | undefined> | Target | undefined;
type Identity = Record<string, string>;
interface Material { cert: string; key: string; ca: string }
interface Destination { port: number; ca?: string | undefined }
interface Binding { port: number; close(): Promise<void> }
export interface Gateway extends Binding { id: string; host: string; origin: string; ca: string | undefined }

export const loopback = '127.0.0.1';
export const runHeader = 'x-sbx-run-id';
export const generationHeader = 'x-sbx-run-generation';
export const errorHeader = 'x-sbx-error-code';

const hopHeaders = new Set(['connection', 'keep-alive', 'proxy-connection', 'proxy-authenticate',
  'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'http2-settings']);
const internalHeaders = new Set(['x-sbx-workload-token', runHeader, generationHeader, errorHeader, 'forwarded', 'via',
  'x-real-ip', 'x-original-url', 'x-rewrite-url']);

function cleanHeaders(headers: Request['headers']): OutgoingHttpHeaders {
  const nominated = new Set(String(headers.connection ?? '').toLowerCase().split(',').map((name) => name.trim()));
  return Object.fromEntries(Object.entries(headers).filter(([name]) =>
    !name.startsWith(':') && !name.startsWith('x-forwarded-') && !hopHeaders.has(name) &&
    !internalHeaders.has(name) && !nominated.has(name)));
}

export async function openLoopback(server: Server): Promise<Binding> {
  const sockets = new Set<Socket>();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  server.listen(0, loopback);
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new RunError('LISTENER_BIND', 'No loopback port was assigned.');
  return {
    port: address.port,
    close: () => new Promise((resolve) => {
      server.close(() => resolve());
      for (const socket of sockets) socket.destroy();
    }),
  };
}

// Use the managed DNS name for Host, SNI and certificate identity, with a fixed loopback connection.
export function requestOptions(url: URL, details: Destination): RequestOptions {
  return {
    hostname: loopback, port: details.port, path: url.pathname + url.search, agent: false,
    ...(details.ca && { ca: details.ca }),
    ...(url.protocol === 'https:' && {
      rejectUnauthorized: true, servername: url.hostname === loopback ? '' : url.hostname,
      checkServerIdentity: (_host, cert) => checkServerIdentity(url.hostname, cert),
    }),
  };
}

function authorityMatches(req: Request, expected: string): boolean {
  const authorities = [];
  const hosts = [];
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const name = req.rawHeaders[i]?.toLowerCase();
    const value = req.rawHeaders[i + 1];
    if (!name || value === undefined) return false;
    if (name === ':authority') authorities.push(value);
    if (name === 'host') hosts.push(value);
  }
  return hosts.length <= 1 && authorities.length <= 1 && (hosts.length > 0 || authorities.length > 0) &&
    [...authorities, ...hosts].every((value) => value.toLowerCase() === expected);
}

function routeRequest(req: Request, authority: string, routes: Route[]): Decision {
  if (!authorityMatches(req, authority)) return { status: 421, invalid: true };
  const path = req.url ?? '';
  if (!/^\/(?!\/)/.test(path) || /[\\#\x00-\x20\x7f]/.test(path)) return { status: 400, invalid: true };
  const query = path.indexOf('?');
  const pathname = query === -1 ? path : path.slice(0, query);
  const route = routes.find(({ match }) => pathname === match.path ||
    match.kind === 'prefix' && (match.path === '/' || pathname.startsWith(match.path + '/')));
  if (!route || route.reject) return { status: route?.reject ?? 404 };
  const forwarded = route.stripPrefix && route.match.path !== '/'
    ? (pathname.slice(route.match.path.length) || '/') + (query === -1 ? '' : path.slice(query)) : path;
  return { route, path: forwarded };
}

function upstream(req: Request, path: string, target: Target, headers: OutgoingHttpHeaders) {
  const url = target.origin ? new URL(target.origin) : undefined;
  const send = url?.protocol === 'https:' ? secureRequest : request;
  return send({
    hostname: loopback, port: target.port, path, method: req.method, headers, agent: false,
    ...(send === secureRequest && { rejectUnauthorized: true }),
  });
}

function failureCode(error: unknown): unknown {
  return error && typeof error === 'object' && 'code' in error ? error.code : undefined;
}

function refusalHeaders(code: unknown, identity: Identity): Identity {
  if (code === ownershipCode) return { ...identity, [errorHeader]: code };
  return {};
}

function forward(req: Request, res: Response, path: string, target: Target, identity: Identity): void {
  const headers = cleanHeaders(req.headers);
  delete headers['host'];
  delete headers['expect'];
  if (headers['content-length'] === undefined &&
      (req.httpVersionMajor === 2 && !req.readableEnded || req.headers['transfer-encoding'] !== undefined ||
        req.headers['content-length'] !== undefined)) headers['transfer-encoding'] = 'chunked';
  const outgoing = upstream(req, path, target, headers);
  let incoming: IncomingMessage | undefined;
  res.once('close', () => {
    outgoing.destroy();
    incoming?.destroy();
  });
  req.once('error', () => outgoing.destroy());
  const fail = () => {
    if (res.destroyed) return;
    if (res.headersSent) res.destroy();
    else {
      const code = target.failure();
      res.writeHead(code ? 503 : 502, refusalHeaders(code, identity)).end();
    }
  };
  outgoing.once('error', fail);
  outgoing.once('upgrade', (_response, socket) => { socket.destroy(); fail(); });
  outgoing.setTimeout(30_000, () => outgoing.destroy(new Error('Upstream idle')));
  outgoing.once('response', (response) => {
    incoming = response;
    response.once('error', fail);
    if (!response.statusCode || !target.current()) {
      response.destroy();
      fail();
      return;
    }
    res.writeHead(response.statusCode, { ...cleanHeaders(response.headers), ...identity });
    res.flushHeaders();
    response.pipe(res);
  });
  req.pipe(outgoing);
}

function endUpgrade(socket: Duplex, code: number, headers: Identity = {}) {
  const fields = Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`).join('');
  socket.end(`HTTP/1.1 ${code} ${STATUS_CODES[code]}\r\nConnection: close\r\nContent-Length: 0\r\n${fields}\r\n`);
}

function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer, path: string, target: Target, identity: Identity) {
  const headers = cleanHeaders(req.headers);
  delete headers['host'];
  delete headers['content-length'];
  delete headers['expect'];
  const outgoing = upstream(req, path, target, { ...headers, connection: 'Upgrade', upgrade: 'websocket' });
  const fail = () => {
    const code = target.failure();
    if (!socket.destroyed) endUpgrade(socket, code ? 503 : 502, refusalHeaders(code, identity));
  };
  socket.once('close', () => outgoing.destroy());
  outgoing.once('error', fail);
  outgoing.setTimeout(5_000, () => outgoing.destroy(new Error('Upstream upgrade timed out')));
  outgoing.once('response', (response) => {
    response.destroy();
    fail();
  });
  outgoing.once('upgrade', (response, peer, first) => {
    peer.on('error', () => socket.destroy());
    if (socket.destroyed || !target.current() || response.statusCode !== 101 ||
        response.headers.upgrade?.toLowerCase() !== 'websocket') {
      peer.destroy();
      fail();
      return;
    }
    if (peer instanceof Socket) peer.setTimeout(0);
    if (socket instanceof Socket) socket.setTimeout(0);
    socket.once('close', () => peer.destroy());
    peer.once('close', () => socket.destroy());
    const fields = { ...cleanHeaders(response.headers), ...identity, connection: 'Upgrade', upgrade: 'websocket' };
    const responseHeaders = Object.entries(fields).flatMap(([name, values]) =>
      [values].flat().map((value) => `${name}: ${value}\r\n`)).join('');
    socket.write('HTTP/1.1 101 Switching Protocols\r\n' + responseHeaders + '\r\n');
    if (first.length) socket.write(first);
    if (head.length) peer.write(head);
    socket.pipe(peer).pipe(socket);
  });
  outgoing.end();
}

async function verifyCertificate(listener: Gateway, signal: AbortSignal) {
  const socket = connect({
    host: loopback, port: listener.port, ca: listener.ca, rejectUnauthorized: true,
    servername: listener.host === loopback ? undefined : listener.host,
    checkServerIdentity: (_hostname, cert) => checkServerIdentity(listener.host, cert),
  });
  try {
    await once(socket, 'secureConnect', { signal: AbortSignal.any([signal, AbortSignal.timeout(3_000)]) });
  } finally {
    socket.destroy();
  }
}

export async function startGateway(listener: Listener, routes: Route[], run: Run, tls: Material | undefined,
  resolveTarget: ResolveTarget, signal: AbortSignal): Promise<Gateway> {
  const { id, hostLabel, location } = listener;
  const host = hostLabel ? `${run.generation}.${hostLabel}.localhost` : loopback;
  const identity = { [runHeader]: run.id, [generationHeader]: run.generation };
  const ordered = routes.filter((route) => route.listener === id).sort((a, b) =>
    Number(b.match.kind === 'exact') - Number(a.match.kind === 'exact') || b.match.path.length - a.match.path.length);
  let server;
  try {
    server = tls ? createSecureServer({ cert: tls.cert, key: tls.key, allowHTTP1: true,
      settings: { maxConcurrentStreams: 64 } }) : createServer();
  } catch {
    throw new RunError('TLS_CONFIG', 'Could not load the listener certificate and key.', { step: id, location });
  }
  let authority: string;
  let origin: string;
  server.on('request', (req: Request, res: Response) => {
    req.on('error', () => res.destroy());
    res.on('error', () => res.destroy());
    const match = routeRequest(req, authority, ordered);
    if ('status' in match) {
      req.resume();
      res.writeHead(match.status, match.invalid ? {} : identity).end();
      return;
    }
    Promise.resolve(match.route.target ? resolveTarget(match.route.target) : undefined).then((target) => {
      if (res.destroyed) return;
      if (target?.current()) forward(req, res, match.path, target, identity);
      else { req.resume(); res.writeHead(503, refusalHeaders(target?.failure(), identity)).end(); }
    }).catch((error: unknown) => {
      req.resume();
      if (!res.destroyed) res.writeHead(503, refusalHeaders(failureCode(error), identity)).end();
    });
  });
  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on('error', () => socket.destroy());
    const match = routeRequest(req, authority, ordered);
    if ('status' in match) return endUpgrade(socket, match.status);
    if (req.headers.origin !== undefined && req.headers.origin !== origin) return endUpgrade(socket, 403);
    if (req.method !== 'GET' || !match.route.websocket || req.headers.upgrade?.toLowerCase() !== 'websocket' ||
        req.headers['sec-websocket-version'] !== '13' || !/^[+/0-9A-Za-z]{22}==$/.test(req.headers['sec-websocket-key'] ?? '') ||
        req.headers['transfer-encoding'] || Number(req.headers['content-length'] ?? 0) !== 0) return endUpgrade(socket, 400);
    socket.pause();
    Promise.resolve(match.route.target ? resolveTarget(match.route.target) : undefined).then((target) => {
      if (socket.destroyed) return;
      if (target?.current()) upgrade(req, socket, head, match.path, target, identity);
      else endUpgrade(socket, 503, refusalHeaders(target?.failure(), identity));
    }).catch((error: unknown) => {
      if (!socket.destroyed) endUpgrade(socket, 503, refusalHeaders(failureCode(error), identity));
    });
  });
  server.on('connect', (_req: IncomingMessage, socket: Duplex) => socket.destroy());
  server.on('sessionError', () => {});
  let bound;
  try {
    bound = await openLoopback(server);
    authority = host + ':' + bound.port;
    origin = (tls ? 'https://' : 'http://') + authority;
    const details = { id, port: bound.port, host, origin, ca: tls?.ca, close: bound.close };
    if (tls) await verifyCertificate(details, signal);
    return details;
  } catch {
    await bound?.close();
    throw new RunError(bound ? 'TLS_IDENTITY' : 'LISTENER_BIND',
      bound ? 'The certificate does not verify for this listener and CA.' : 'Could not bind the loopback listener.',
      { step: id, location });
  }
}
