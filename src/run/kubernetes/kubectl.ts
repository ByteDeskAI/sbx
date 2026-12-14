import type { BigIntStats } from 'node:fs';
import { field } from './wire.ts';
import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { DiscoveryError } from '../../errors.ts';
import { executableIdentity } from '../../trust/identity.ts';
import { RunError } from '../errors.ts';

export interface Settings { kubectl?: string; context?: string; kubeconfig?: string; namespacePrefix?: string }
export interface Pin { path: string; sha256: string }
export interface Limits { callMs?: number; goneMs?: number }
interface Local { server: string; name: unknown }
interface Options { input?: object | undefined; timeoutMs?: number | undefined; signal?: AbortSignal }
interface Result { code: number | null; stdout: string; stderr: string }
export interface Command { executable: string; args: string[]; env: Record<string, string> }
interface Kubectl {
  local(): Promise<Local>;
  call(args: string[], options?: Options): Promise<Result>;
  pin(): Promise<Pin>;
  get(path: string): Promise<unknown>;
  post(path: string, body: object): Promise<unknown>;
  put(path: string, body: object): Promise<unknown>;
  delete(path: string, body: object): Promise<unknown>;
  command(args: string[]): Promise<Command>;
}

// Every call to the cluster goes through one pinned `kubectl` program. This module starts it and
// decides which cluster it may reach. Nothing else in sbx starts kubectl.

const maxOutput = 8 * 1024 * 1024;
const maxStderr = 16 * 1024;
const requestSeconds = 10;
const loopbackHosts = ['127.0.0.1', '[::1]', 'localhost'];
// A discovery cache would be written under the operator's home. This path cannot be created, so none is kept.
const noCache = '/dev/null/sbx';

const unavailable = (message = 'Could not reach the local cluster through the accepted kubectl.'): RunError =>
  new RunError('ENGINE_UNAVAILABLE', message);
export const unexpected = (): RunError => new RunError('ENGINE_RESPONSE', 'The cluster returned an unexpected response.');

// Reasons that are an answer from the API server: the request changed nothing.
const refusals = ['AlreadyExists', 'BadRequest', 'Conflict', 'Forbidden', 'Gone', 'Invalid', 'MethodNotAllowed', 'NotAcceptable',
  'NotFound', 'RequestEntityTooLarge', 'Unauthorized', 'UnsupportedMediaType'];

/** The API server's reason for a failed call, such as `NotFound`, or undefined when kubectl gave none. */
export const serverReason = (stderr: string): string | undefined => /^Error from server \(([A-Za-z]+)\):/m.exec(stderr)?.[1];

/** Loopback only. A cluster on another machine breaks the "your machine only" rule. */
export function localServer(server: string): boolean {
  let url;
  try { url = new URL(server); } catch { url = undefined; }
  return url !== undefined && url.protocol === 'https:' && loopbackHosts.includes(url.hostname) && !url.username && !url.password;
}

/**
 * Opens the kubectl of one provider instance. `pin` is the path and SHA-256 that the grant or the run
 * journal recorded. Without one, the first use pins the program as found. `callMs` bounds one call.
 */
export function openKubectl({ kubectl, context, kubeconfig }: Settings = {}, pin?: Pin,
  { callMs = (requestSeconds + 5) * 1000 }: Limits = {}): Kubectl {
  let pinned = pin;
  let seen: string | undefined;
  let cluster: Promise<Local> | undefined;

  function settings(): string {
    if (typeof kubectl !== 'string' || !isAbsolute(kubectl) || typeof context !== 'string' || !context ||
        (kubeconfig !== undefined && (typeof kubeconfig !== 'string' || !isAbsolute(kubeconfig)))) {
      throw new DiscoveryError('ENGINE_KUBECTL', 'The kubernetes provider needs a context and absolute paths to kubectl ' +
        'and to the kubeconfig, from machine or private settings.');
    }
    return kubectl;
  }

  // Hashes the program before use. A later call hashes again only when the file's identity changed.
  async function program(): Promise<string> {
    const executable = settings();
    const mark = (info: BigIntStats) => [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
    const before = pinned && await stat(pinned.path, { bigint: true }).then(mark, () => undefined);
    if (pinned && before !== undefined && before === seen) return pinned.path;
    let actual: Pin;
    try {
      const result = await executableIdentity(pinned?.path ?? executable, 'ENGINE_KUBECTL', () => {}, undefined);
      const path = field(result, 'path');
      if (typeof path !== 'string' || typeof result?.sha256 !== 'string') throw unavailable();
      actual = { path, sha256: result.sha256 };
    } catch (error) {
      if (!(error instanceof DiscoveryError)) throw error;
      throw new RunError('ENGINE_KUBECTL', 'The kubectl program is missing or cannot be executed.');
    }
    if (pinned && (actual.path !== pinned.path || actual.sha256 !== pinned.sha256)) {
      throw new RunError('ENGINE_KUBECTL', 'The kubectl program differs from the one that was approved. Review the plan again.');
    }
    pinned ??= { path: actual.path, sha256: actual.sha256 };
    seen = await stat(pinned.path, { bigint: true }).then(mark, () => undefined);
    return pinned.path;
  }

  // The flags of every call. The environment is empty, so these alone choose the cluster.
  const globals = (server?: string, timeout = requestSeconds) => [
    '--kubeconfig=' + (kubeconfig ?? join(homedir(), '.kube', 'config')), '--context=' + context,
    '--request-timeout=' + timeout + 's', '--cache-dir=' + noCache, ...(server ? ['--server=' + server] : []),
  ];

  // No shell, an empty environment, its own process group, a time limit and bounded output.
  async function spawned(path: string, args: string[], { input, timeoutMs = callMs, signal }: Options = {}): Promise<Result> {
    signal?.throwIfAborted();
    const done = Promise.withResolvers<Result>();
    const child = spawn(path, args, { env: {}, detached: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
    const stdout: Buffer[] = [];
    let size = 0;
    let stderr = Buffer.alloc(0);
    let failure: unknown;
    let exited = child.pid === undefined;
    const stop = (error: unknown) => {
      failure ??= error;
      if (exited || child.pid === undefined) {
        child.stdout.destroy();
        child.stderr.destroy();
        return;
      }
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch (error) {
        if (field(error, 'code') !== 'ESRCH') child.kill('SIGKILL');
      }
    };
    const late = () => stop(new RunError('ENGINE_TIMEOUT', `kubectl did not finish within ${timeoutMs} ms.`));
    const timer = setTimeout(late, timeoutMs);
    const cancel = () => stop(signal?.reason);
    signal?.addEventListener('abort', cancel, { once: true });
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxOutput) stop(unexpected());
      else stdout.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < maxStderr) stderr = Buffer.concat([stderr, chunk]).subarray(0, maxStderr);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input === undefined ? undefined : JSON.stringify(input));
    child.once('error', () => {
      exited = true;
      done.reject(failure ?? unavailable('The kubectl program could not be started.'));
    });
    child.once('exit', () => { exited = true; });
    child.once('close', (code) => (failure ? done.reject(failure)
      : done.resolve({ code, stdout: Buffer.concat(stdout).toString('utf8'), stderr: stderr.toString('utf8') })));
    try {
      return await done.promise;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
    }
  }

  // Read from the kubeconfig before anything else, once for this command. Every later call names
  // this server itself, so a kubeconfig that changes afterwards cannot move the command elsewhere.
  function local(): Promise<Local> {
    cluster ??= (async () => {
      const { code, stdout } = await spawned(await program(), [...globals(), 'config', 'view', '--minify', '-o', 'json']);
      if (code !== 0) throw unavailable(`The kubeconfig has no usable context named "${context}".`);
      let view: unknown;
      try { view = JSON.parse(stdout); } catch { throw unexpected(); }
      const record = field(view, 'clusters', '0');
      const entry = field(record, 'cluster');
      const server = field(entry, 'server');
      const user = field(view, 'users', '0', 'user');
      if (typeof server !== 'string') throw unexpected();
      if (!localServer(server) || field(entry, 'proxy-url') !== undefined) {
        throw new DiscoveryError('PROVIDER_REMOTE', `The kubernetes provider reaches only a cluster on this machine. The ` +
          `context "${context}" names a server that is not on a loopback address, or goes through a proxy.`);
      }
      // A credential plug-in is another program, started by kubectl with the kubeconfig's own arguments.
      if (field(user, 'exec') !== undefined || field(user, 'auth-provider') !== undefined) {
        throw new RunError('ENGINE_UNSUPPORTED', 'The kubernetes provider does not run credential plug-ins. Use a context ' +
          'with a client certificate or a token, as local clusters write.');
      }
      return { server, name: field(record, 'name') };
    })();
    return cluster;
  }

  async function call(args: string[], options?: Options): Promise<Result> {
    const { server } = await local();
    return spawned(await program(), [...globals(server), ...args], options);
  }

  // One REST call. kubectl is the transport: `--raw` sends the path as given and prints the reply.
  async function api(verb: 'create' | 'replace' | 'get' | 'delete', path: string, body?: object,
    { absent = false, timeoutMs }: { absent?: boolean; timeoutMs?: number } = {}): Promise<unknown> {
    const { code, stdout, stderr } = await call([verb, '--raw', path, ...(body === undefined ? [] : ['-f', '-'])],
      { input: body, timeoutMs });
    if (code !== 0) {
      const reason = serverReason(stderr);
      if (reason === 'NotFound' && absent) return null;
      if (!reason) throw unavailable();
      throw Object.assign(new RunError('ENGINE_OPERATION', `The cluster refused the request: ${reason}.`),
        { reason, refused: refusals.includes(reason) });
    }
    try { return JSON.parse(stdout); } catch { throw unexpected(); }
  }

  return {
    local,
    call,
    pin: async () => { await program(); if (!pinned) throw unexpected(); return { ...pinned }; },
    /** `null` when the object is absent. */
    get: (path) => api('get', path, undefined, { absent: true }),
    post: (path, body) => api('create', path, body),
    put: (path, body) => api('replace', path, body),
    /** Deletes with the body's preconditions. `null` when the object is already gone. */
    delete: (path, body) => api('delete', path, body, { absent: true }),
    /** A long-lived kubectl command for sbx to start itself, such as a port-forward. */
    async command(args) {
      const { server } = await local();
      return { executable: await program(), args: [...globals(server, 0), ...args], env: {} };
    },
  };
}
