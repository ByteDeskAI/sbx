import type { Machine } from '../wiring/contracts.ts';
import type { DataObject } from '../compose/yaml.ts';
import { registered, type Descriptor, type Transports, type Transport } from './registration.ts';
import { decodeResponse } from './wire.ts';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { DiscoveryError } from '../errors.ts';
import { isWithin } from '../files.js';
import { executableIdentity } from '../trust/identity.js';

export const spiWireVersion = '0.2';

const semverPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
interface ParsedSemver { major: number; minor: number; patch: number; pre: readonly string[] }
export interface ProviderRecord {
  readonly descriptor: Descriptor;
  readonly file: string;
  readonly contractVersion: string;
  readonly parsedVer: ParsedSemver;
}
interface Filter {
  readonly contractRange?: string | undefined;
  readonly requiredFeatures?: readonly string[];
}
interface ResolutionOptions extends Filter {
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly preferredId?: string | undefined;
}
interface Candidate {
  readonly id: string;
  readonly status: 'eligible' | 'skipped';
  readonly reason?: string;
  readonly contractVersion: string;
  readonly priority: number;
}
interface Resolution {
  readonly provider: ProviderRecord | null;
  readonly tier: 'env' | 'user-binding' | 'auto-priority' | 'fallback';
  readonly directive: string;
  readonly candidates: readonly Candidate[];
}
export interface CallOptions {
  readonly roots?: readonly string[];
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal | undefined;
}
export type Outcome<T = object> =
  | { readonly ok: true; readonly provider: string; readonly transport: Transport; readonly result: T }
  | { readonly ok: false; readonly provider?: string; readonly error: { readonly code: string; readonly message: string } };

const isMap = (value: unknown): value is DataObject => typeof value === 'object' && value !== null && !Array.isArray(value);



export function parseSemver(raw: unknown): ParsedSemver | null {
  const match = String(raw ?? '').trim().match(semverPattern);
  if (!match || match[4]?.split('.').some(id => !id || /^0\d+$/.test(id))) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    pre: match[4] ? match[4].split('.') : [],
  };
}

function compareSemver(a: ParsedSemver, b: ParsedSemver) {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (!a.pre.length && !b.pre.length) return 0;
  if (!a.pre.length) return 1;
  if (!b.pre.length) return -1;
  for (const [index, left] of a.pre.entries()) {
    const right = b.pre[index];
    if (right === undefined) return 1;
    if (left === right) continue;
    const numericLeft = /^\d+$/.test(left);
    const numericRight = /^\d+$/.test(right);
    if (numericLeft !== numericRight) return numericLeft ? -1 : 1;
    if (numericLeft && left.length !== right.length) return left.length - right.length;
    return left < right ? -1 : 1;
  }
  return a.pre.length - b.pre.length;
}

function defaultContractVersion(contractId: string) {
  const epoch = String(contractId).slice(String(contractId).lastIndexOf('@') + 1);
  return epoch.startsWith('0.') ? `${epoch}.0` : `${epoch}.0.0`;
}

function matchesEpoch(contractId: string, ver: ParsedSemver) {
  const epoch = String(contractId).slice(String(contractId).lastIndexOf('@') + 1);
  if (epoch.startsWith('0.')) return ver.major === 0 && ver.minor === Number(epoch.slice(2));
  return ver.major === Number(epoch);
}

export function satisfiesSemver(version: string | ParsedSemver, range?: string): boolean {
  if (!range || range === '*') return true;
  const sv = typeof version === 'string' ? parseSemver(version) : version;
  if (!sv) return false;
  const match = String(range).trim().match(/^(\^|~|>=|<=|>|<|=)?(.+)$/);
  if (!match) return false;
  const op = match[1] || '=';
  const target = parseSemver(match[2]);
  if (!target) return false;
  if (sv.pre.length && (!target.pre.length || sv.major !== target.major || sv.minor !== target.minor || sv.patch !== target.patch)) {
    return false;
  }
  const cmp = compareSemver(sv, target);
  if (op === '=') return cmp === 0;
  if (op === '>') return cmp > 0;
  if (op === '>=') return cmp >= 0;
  if (op === '<') return cmp < 0;
  if (op === '<=') return cmp <= 0;
  if (op === '~') return cmp >= 0 && sv.major === target.major && sv.minor === target.minor;
  if (op === '^') {
    if (cmp < 0 || sv.major !== target.major) return false;
    if (target.major > 0) return true;
    if (target.minor > 0) return sv.minor === target.minor;
    return sv.minor === 0 && sv.patch === target.patch;
  }
  return false;
}

export function resolveSpiHome({ spiHome, configHome, env = process.env, home = homedir() }: Machine = {}): string {
  if (spiHome) return spiHome;
  if (env['HARNESS_SPI_HOME'] && isAbsolute(env['HARNESS_SPI_HOME'])) return env['HARNESS_SPI_HOME'];
  if (configHome) return join(configHome, 'harness-spi');
  if (env['XDG_CONFIG_HOME'] && isAbsolute(env['XDG_CONFIG_HOME'])) return join(env['XDG_CONFIG_HOME'], 'harness-spi');
  return join(home, '.config', 'harness-spi');
}

export function contractBindEnvName(contractId: string): string {
  const [name = '', epoch = '1'] = String(contractId).split('@');
  const cleanName = name.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').toUpperCase();
  const cleanEpoch = 'V' + epoch.replace(/\./g, '_');
  return `HARNESS_SPI_BIND_${cleanName}_${cleanEpoch}`;
}

async function readJsonSafe(path: string): Promise<DataObject | null> {
  try {
    const raw = await readFile(path, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    return isMap(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export async function listContractProviders(spiHome: string, contractId: string): Promise<ProviderRecord[]> {
  const dir = join(spiHome, 'contracts', contractId, 'providers');
  let entries;
  try {
    entries = await readdir(dir);
  } catch {
    return [];
  }
  const providers: ProviderRecord[] = [];
  for (const name of entries.sort()) {
    if (!name.endsWith('.json')) continue;
    const file = join(dir, name);
    const descriptor = await readJsonSafe(file);
    if (!registered(descriptor, contractId)) continue;
    const contractVersion = typeof descriptor.contractVersion === 'string'
      ? descriptor.contractVersion
      : defaultContractVersion(contractId);
    const parsedVer = parseSemver(contractVersion);
    if (!parsedVer || !matchesEpoch(contractId, parsedVer)) continue;
    providers.push({ descriptor, file, contractVersion, parsedVer });
  }
  providers.sort((a, b) => (b.descriptor.priority ?? 0) - (a.descriptor.priority ?? 0) ||
    a.descriptor.id.localeCompare(b.descriptor.id));
  return providers;
}

function isEligible(record: ProviderRecord, { contractRange, requiredFeatures = [] }: Filter = {}): { ok: boolean; reason?: string } {
  const { descriptor, parsedVer } = record;
  if (descriptor.enabled === false) return { ok: false, reason: 'disabled' };
  if (!satisfiesSemver(parsedVer, contractRange)) return { ok: false, reason: 'version-mismatch' };
  const features = descriptor.features ?? [];
  for (const feat of requiredFeatures) {
    if (!features.includes(feat)) return { ok: false, reason: `missing-feature:${feat}` };
  }
  return { ok: true };
}

export async function resolveSingletonProvider(spiHome: string, contractId: string, options: ResolutionOptions = {}): Promise<Resolution> {
  const { env = process.env, contractRange, requiredFeatures = [], preferredId } = options;
  const all = await listContractProviders(spiHome, contractId);
  const eligible: ProviderRecord[] = [];
  const candidates: Candidate[] = [];
  for (const rec of all) {
    const check = isEligible(rec, { contractRange, requiredFeatures });
    candidates.push({
      id: rec.descriptor.id,
      status: check.ok ? 'eligible' : 'skipped',
      ...(check.reason && { reason: check.reason }),
      contractVersion: rec.contractVersion,
      priority: rec.descriptor.priority ?? 0,
    });
    if (check.ok) eligible.push(rec);
  }

  if (preferredId) {
    const match = eligible.find((r) => r.descriptor.id === preferredId) ?? null;
    return { provider: match, tier: match ? 'user-binding' : 'fallback', directive: `preferred:${preferredId}`, candidates };
  }

  const envVar = contractBindEnvName(contractId);
  const envDirective = env[envVar]?.trim();
  if (envDirective) {
    if (envDirective === 'off' || envDirective === 'none') {
      return { provider: null, tier: 'env', directive: `${envVar}=${envDirective}`, candidates };
    }
    const match = eligible.find((r) => r.descriptor.id === envDirective) ?? null;
    return { provider: match, tier: match ? 'env' : 'fallback', directive: `${envVar}=${envDirective}`, candidates };
  }

  const bindings = await readJsonSafe(join(spiHome, 'bindings.json'));
  const boundEntry = isMap(bindings?.['contracts']) ? bindings['contracts'][contractId] : undefined;
  const boundId = typeof boundEntry === 'string' ? boundEntry : (isMap(boundEntry) ? boundEntry['provider'] : undefined);
  if (typeof boundId === 'string' && boundId) {
    const match = eligible.find((r) => r.descriptor.id === boundId) ?? null;
    if (match) return { provider: match, tier: 'user-binding', directive: `bindings.json:${boundId}`, candidates };
  }

  if (eligible[0]) {
    return { provider: eligible[0], tier: 'auto-priority', directive: 'priority', candidates };
  }
  return { provider: null, tier: 'fallback', directive: 'none', candidates };
}

export async function resolveOrderedProviders(spiHome: string, contractId: string, options: Filter = {}): Promise<ProviderRecord[]> {
  const all = await listContractProviders(spiHome, contractId);
  return all.filter((rec) => isEligible(rec, options).ok);
}

function getTransportConfig<K extends keyof Transports>(descriptor: Descriptor, kind: K): Transports[K] | null {
  return descriptor.transports?.[kind] ?? descriptor[kind] ?? null;
}


export async function invokeExecTransport<P extends object>(descriptor: Descriptor, op: string, params: P,
  { roots = [], timeoutMs = 5_000, signal }: CallOptions = {}): Promise<Outcome> {
  if (signal?.aborted) return { ok: false, error: { code: 'ABORTED', message: 'SPI invocation aborted.' } };
  const execCfg = getTransportConfig(descriptor, 'exec');
  if (!execCfg || typeof execCfg.command !== 'string' || !isAbsolute(execCfg.command)) {
    return { ok: false, error: { code: 'UNAVAILABLE', message: `Provider "${descriptor.id}" has no valid absolute exec command.` } };
  }
  const checkOutside = (candidate: string) => {
    for (const root of roots) {
      if (root && isWithin(root, candidate)) {
        throw new DiscoveryError('SPI_UNSAFE_PROVIDER', 'An SPI provider executable cannot live inside the checkout.');
      }
    }
  };
  let executable: string;
  try {
    const verified: unknown = await executableIdentity(execCfg.command, 'SPI_UNAVAILABLE', checkOutside);
    if (!verified || typeof verified !== 'object' || !('path' in verified) || typeof verified.path !== 'string') {
      throw new DiscoveryError('SPI_UNAVAILABLE', 'Provider has no verified executable.');
    }
    executable = verified.path;
    for (const arg of (execCfg.args ?? [])) {
      if (typeof arg === 'string' && isAbsolute(arg)) checkOutside(arg);
    }
  } catch (err) {
    return { ok: false, error: { code: err instanceof DiscoveryError ? String(err.code) : 'UNAVAILABLE',
      message: err instanceof Error ? err.message : 'Provider unavailable.' } };
  }

  const effectiveTimeout = Math.min(Math.max(Number(execCfg.timeoutMs ?? timeoutMs) || timeoutMs, 250), 30_000);
  const reqId = randomUUID();
  const payload = JSON.stringify({
    spi: spiWireVersion,
    id: reqId,
    contract: descriptor.contract,
    op,
    params: params ?? {},
    context: {},
  }) + '\n';

  const home = await mkdtemp(join(tmpdir(), 'sbx-spi-'));
  return new Promise<Outcome>((resolve) => {
    let settled = false;
    let stdout = '';
    const child = spawn(executable, execCfg.args ?? [], {
      cwd: home,
      env: {
        PATH: '/usr/bin:/bin',
        HOME: home,
        TMPDIR: home,
        LANG: 'C',
      },
      detached: true,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const killGroup = () => {
      if (!child.pid) return;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {}
    };

    const finish = (outcome: Outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      killGroup();
      void rm(home, { recursive: true, force: true }).then(() => resolve(outcome), () =>
        resolve({ ok: false, error: { code: 'UNAVAILABLE', message: 'Could not clean up SPI session.' } }));
    };

    const onAbort = () => finish({ ok: false, error: { code: 'ABORTED', message: 'SPI invocation aborted.' } });

    const timer = setTimeout(() => {
      finish({ ok: false, error: { code: 'TIMEOUT', message: `SPI provider "${descriptor.id}" timed out after ${effectiveTimeout} ms.` } });
    }, effectiveTimeout);

    child.on('error', (err) => {
      finish({ ok: false, error: { code: 'UNAVAILABLE', message: err.message } });
    });

    child.stdin.on('error', () => {});
    child.stderr.resume();
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) return onAbort();
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
      if (Buffer.byteLength(stdout) > 2 * 1024 * 1024) {
        finish({ ok: false, error: { code: 'LIMIT', message: 'SPI provider exceeded 2 MiB output limit.' } });
      }
    });

    child.on('close', (code) => {
      if (settled) return;
      if (code !== 0 || !stdout.trim()) {
        return finish({ ok: false, error: { code: 'UNAVAILABLE', message: 'SPI provider did not complete.' } });
      }
      finish(decodeResponse(stdout, reqId, descriptor.id));
    });

    child.stdin.end(payload);
  });
}

async function readDiscoveryState(descriptor: Descriptor, op: string, params: object, hasExecFallback: boolean): Promise<DataObject | null> {
  const stateCfg = getTransportConfig(descriptor, 'state');
  if (!stateCfg || typeof stateCfg.registryFile !== 'string') return null;
  if (hasExecFallback && typeof stateCfg.maxStalenessMs === 'number' && stateCfg.maxStalenessMs > 0) {
    try {
      const info = await stat(stateCfg.registryFile);
      if (Date.now() - info.mtimeMs > stateCfg.maxStalenessMs) return null;
    } catch {
      return null;
    }
  }
  const registry = await readJsonSafe(stateCfg.registryFile);
  if (!registry) return null;

  const rawHarnesses = isMap(registry['harnesses']) ? registry['harnesses'] : {};
  const detectedIds = Array.isArray(registry['detectedIds'])
    ? registry['detectedIds'].filter((id) => typeof id === 'string')
    : Array.isArray(registry['detectedHarnesses'])
      ? registry['detectedHarnesses'].filter((id) => typeof id === 'string')
      : Object.keys(rawHarnesses).filter((id) => isMap(rawHarnesses[id]) && rawHarnesses[id]['detected'] === true);

  if (op === 'resolve-homes') {
    const homes: Record<string, string> = {};
    for (const [id, entry] of Object.entries(rawHarnesses)) {
      if (isMap(entry) && typeof entry['configDir'] === 'string') homes[id] = entry['configDir'];
    }
    return { homes, updatedAt: registry['updatedAt'] ?? null };
  }

  const enriched: Record<string, DataObject> = {};
  const allIds = new Set([...Object.keys(rawHarnesses), ...detectedIds]);
  for (const id of allIds) {
    const entry = isMap(rawHarnesses[id]) ? rawHarnesses[id] : {};
    let detail = null;
    if (typeof stateCfg.harnessesDir === 'string') {
      detail = await readJsonSafe(join(stateCfg.harnessesDir, `${id}.json`));
    } else if (typeof entry['detailFile'] === 'string') {
      detail = await readJsonSafe(entry['detailFile']);
    }
    if (Object.keys(entry).length || detail) {
      enriched[id] = detail ? { ...entry, ...detail } : { ...entry };
    }
  }

  if (op === 'get-harness') {
    const id = 'id' in params ? params.id : null;
    return { harness: (typeof id === 'string' && enriched[id]) ? enriched[id] : null };
  }
  if (op === 'detect') {
    return {
      detectedIds,
      harnesses: enriched,
      updatedAt: registry['updatedAt'] ?? null,
    };
  }
  return null;
}

export async function invokeProviderRecord(record: ProviderRecord, op: string, params: object = {},
  options: CallOptions = {}): Promise<Outcome> {
  const { descriptor } = record;
  const inferredTransport = getTransportConfig(descriptor, 'exec')
    ? 'exec'
    : getTransportConfig(descriptor, 'state')
      ? 'state'
      : getTransportConfig(descriptor, 'static')
        ? 'static'
        : 'exec';
  const routes = descriptor.opRouting?.[op] ?? [descriptor.transport ?? inferredTransport];
  const hasExec = routes.includes('exec') || descriptor.transport === 'hybrid';

  for (const transport of routes) {
    if (options.signal?.aborted) return { ok: false, error: { code: 'ABORTED', message: 'SPI invocation aborted.' } };
    if (transport === 'static') {
      const staticCfg = getTransportConfig(descriptor, 'static');
      if (isMap(staticCfg)) {
        const result = Object.hasOwn(staticCfg, op) ? staticCfg[op] : staticCfg;
        if (isMap(result)) return { ok: true, provider: descriptor.id, transport: 'static', result };
      }
    }
    if (transport === 'state' || (transport === 'hybrid' && getTransportConfig(descriptor, 'state'))) {
      if (descriptor.contract === 'harness-discovery@1') {
        const stateResult = await readDiscoveryState(descriptor, op, params, hasExec);
        if (stateResult) return { ok: true, provider: descriptor.id, transport: 'state', result: stateResult };
      }
    }
    if (transport === 'exec' || (transport === 'hybrid' && getTransportConfig(descriptor, 'exec'))) {
      const execOutcome = await invokeExecTransport(descriptor, op, params, options);
      if (execOutcome.ok) return execOutcome;
      if (routes.at(-1) === transport) return execOutcome;
    }
  }
  return { ok: false, provider: descriptor.id, error: { code: 'UNSUPPORTED_OP', message: `No usable transport for "${op}".` } };
}
