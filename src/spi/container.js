import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { DiscoveryError } from '../errors.js';
import { isWithin } from '../files.js';
import { executableIdentity } from '../trust/identity.js';

export const spiWireVersion = '0.2';

const semverPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const isMap = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * @typedef {object} ParsedSemver
 * @property {number} major
 * @property {number} minor
 * @property {number} patch
 * @property {readonly string[]} pre
 */

/**
 * @typedef {object} SpiProviderDescriptor
 * @property {string} id
 * @property {string} contract
 * @property {string} [contractVersion]
 * @property {string} [name]
 * @property {string} [version]
 * @property {boolean} [enabled]
 * @property {number} [priority]
 * @property {readonly string[]} [features]
 * @property {string} [transport]
 * @property {Record<string, readonly string[]>} [opRouting]
 * @property {Record<string, unknown>} [static]
 * @property {{registryFile?: string, harnessesDir?: string, workspacesDir?: string, maxStalenessMs?: number}} [state]
 * @property {{command: string, args?: readonly string[], timeoutMs?: number}} [exec]
 * @property {{state?: object, static?: object, exec?: object}} [transports]
 * @property {{mode?: string, path?: string}} [health]
 */

/**
 * @param {unknown} raw
 * @returns {ParsedSemver | null}
 */
export function parseSemver(raw) {
  const match = String(raw ?? '').trim().match(semverPattern);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    pre: match[4] ? match[4].split('.') : [],
  };
}

function compareSemver(a, b) {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (!a.pre.length && !b.pre.length) return 0;
  if (!a.pre.length) return 1;
  if (!b.pre.length) return -1;
  return a.pre.join('.').localeCompare(b.pre.join('.'));
}

function defaultContractVersion(contractId) {
  const epoch = String(contractId).slice(String(contractId).lastIndexOf('@') + 1);
  return epoch.startsWith('0.') ? `${epoch}.0` : `${epoch}.0.0`;
}

function matchesEpoch(contractId, ver) {
  const epoch = String(contractId).slice(String(contractId).lastIndexOf('@') + 1);
  if (epoch.startsWith('0.')) return ver.major === 0 && ver.minor === Number(epoch.slice(2));
  return ver.major === Number(epoch);
}

/**
 * @param {string | ParsedSemver} version
 * @param {string | null | undefined} range
 * @returns {boolean}
 */
export function satisfiesSemver(version, range) {
  if (!range || range === '*') return true;
  const sv = typeof version === 'string' ? parseSemver(version) : version;
  if (!sv) return false;
  const match = String(range).trim().match(/^(\^|~|>=|<=|>|<|=)?(.+)$/);
  if (!match) return false;
  const op = match[1] || '=';
  const target = parseSemver(match[2]);
  if (!target) return false;
  if (sv.pre.length && (sv.major !== target.major || sv.minor !== target.minor || sv.patch !== target.patch)) {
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

/**
 * Resolves the Harness SPI home directory, keeping test `configHome` hermetic automatically.
 *
 * @param {{spiHome?: string, configHome?: string, env?: NodeJS.ProcessEnv, home?: string}} [options]
 * @returns {string}
 */
export function resolveSpiHome({ spiHome, configHome, env = process.env, home = homedir() } = {}) {
  if (spiHome) return spiHome;
  if (env.HARNESS_SPI_HOME && isAbsolute(env.HARNESS_SPI_HOME)) return env.HARNESS_SPI_HOME;
  if (configHome) return join(configHome, 'harness-spi');
  if (env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME)) return join(env.XDG_CONFIG_HOME, 'harness-spi');
  return join(home, '.config', 'harness-spi');
}

/**
 * Converts a contract ID like `harness-discovery@1` or `agent-invocation@0.1` into its
 * `HARNESS_SPI_BIND_*` environment variable name.
 *
 * @param {string} contractId
 * @returns {string}
 */
export function contractBindEnvName(contractId) {
  const [name, epoch = '1'] = String(contractId).split('@');
  const cleanName = name.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').toUpperCase();
  const cleanEpoch = 'V' + epoch.replace(/\./g, '_');
  return `HARNESS_SPI_BIND_${cleanName}_${cleanEpoch}`;
}

async function readJsonSafe(path) {
  try {
    const raw = await readFile(path, 'utf8');
    const parsed = JSON.parse(raw);
    return isMap(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Lists all provider descriptors registered for `contractId` under `spiHome`.
 *
 * @param {string} spiHome
 * @param {string} contractId
 * @returns {Promise<Array<{descriptor: SpiProviderDescriptor, file: string, contractVersion: string, parsedVer: ParsedSemver}>>}
 */
export async function listContractProviders(spiHome, contractId) {
  const dir = join(spiHome, 'contracts', contractId, 'providers');
  let entries;
  try {
    entries = await readdir(dir);
  } catch {
    return [];
  }
  const providers = [];
  for (const name of entries.sort()) {
    if (!name.endsWith('.json')) continue;
    const file = join(dir, name);
    const descriptor = await readJsonSafe(file);
    if (!descriptor || typeof descriptor.id !== 'string' || descriptor.contract !== contractId) continue;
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

function isEligible(record, { contractRange, requiredFeatures = [] } = {}) {
  const { descriptor, parsedVer } = record;
  if (descriptor.enabled === false) return { ok: false, reason: 'disabled' };
  if (!satisfiesSemver(parsedVer, contractRange)) return { ok: false, reason: 'version-mismatch' };
  const features = descriptor.features ?? [];
  for (const feat of requiredFeatures) {
    if (!features.includes(feat)) return { ok: false, reason: `missing-feature:${feat}` };
  }
  return { ok: true };
}

/**
 * Resolves a singleton Harness SPI provider using machine-safe precedence:
 * explicit preferredId -> `HARNESS_SPI_BIND_*` env -> user `bindings.json` -> `auto-priority` -> `fallback`.
 *
 * @param {string} spiHome
 * @param {string} contractId
 * @param {{env?: NodeJS.ProcessEnv, contractRange?: string, requiredFeatures?: readonly string[], preferredId?: string}} [options]
 */
export async function resolveSingletonProvider(spiHome, contractId, options = {}) {
  const { env = process.env, contractRange, requiredFeatures = [], preferredId } = options;
  const all = await listContractProviders(spiHome, contractId);
  const eligible = [];
  const candidates = [];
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
  const boundEntry = isMap(bindings?.contracts) ? bindings.contracts[contractId] : undefined;
  const boundId = typeof boundEntry === 'string' ? boundEntry : (isMap(boundEntry) ? boundEntry.provider : undefined);
  if (typeof boundId === 'string' && boundId) {
    const match = eligible.find((r) => r.descriptor.id === boundId) ?? null;
    if (match) return { provider: match, tier: 'user-binding', directive: `bindings.json:${boundId}`, candidates };
  }

  if (eligible.length > 0) {
    return { provider: eligible[0], tier: 'auto-priority', directive: 'priority', candidates };
  }
  return { provider: null, tier: 'fallback', directive: 'none', candidates };
}

/**
 * Resolves all eligible providers for a `collection` or `pipeline` contract in priority order.
 */
export async function resolveOrderedProviders(spiHome, contractId, options = {}) {
  const all = await listContractProviders(spiHome, contractId);
  return all.filter((rec) => isEligible(rec, options).ok);
}

function getTransportConfig(descriptor, kind) {
  return descriptor.transports?.[kind] ?? descriptor[kind] ?? null;
}

/**
 * Executes a v0.2 NDJSON `exec` provider call inside a clean, detached process group.
 * Refuses any executable inside `roots` (checkout roots).
 */
export async function invokeExecTransport(descriptor, op, params, { roots = [], timeoutMs = 5_000, signal } = {}) {
  const execCfg = getTransportConfig(descriptor, 'exec');
  if (!isMap(execCfg) || typeof execCfg.command !== 'string' || !isAbsolute(execCfg.command)) {
    return { ok: false, error: { code: 'UNAVAILABLE', message: `Provider "${descriptor.id}" has no valid absolute exec command.` } };
  }
  const checkOutside = (candidate) => {
    for (const root of roots) {
      if (root && isWithin(root, candidate)) {
        throw new DiscoveryError('SPI_UNSAFE_PROVIDER', 'An SPI provider executable cannot live inside the checkout.');
      }
    }
  };
  let verified;
  try {
    verified = await executableIdentity(execCfg.command, 'SPI_UNAVAILABLE', checkOutside);
    for (const arg of (Array.isArray(execCfg.args) ? execCfg.args : [])) {
      if (typeof arg === 'string' && isAbsolute(arg)) checkOutside(arg);
    }
  } catch (err) {
    return { ok: false, error: { code: err.code ?? 'UNAVAILABLE', message: err.message } };
  }

  const effectiveTimeout = Math.min(Math.max(Number(execCfg.timeoutMs ?? timeoutMs) || timeoutMs, 250), 30_000);
  const home = await mkdtemp(join(tmpdir(), 'sbx-spi-'));
  const reqId = randomUUID();
  const payload = JSON.stringify({
    spi: spiWireVersion,
    id: reqId,
    contract: descriptor.contract,
    op,
    params: params ?? {},
    context: {},
  }) + '\n';

  return new Promise((resolve) => {
    let settled = false;
    let stdout = '';
    const child = spawn(verified.path, Array.isArray(execCfg.args) ? execCfg.args : [], {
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

    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      killGroup();
      rm(home, { recursive: true, force: true }).finally(() => resolve(outcome));
    };

    const onAbort = () => finish({ ok: false, error: { code: 'ABORTED', message: 'SPI invocation aborted.' } });
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) return onAbort();

    const timer = setTimeout(() => {
      finish({ ok: false, error: { code: 'TIMEOUT', message: `SPI provider "${descriptor.id}" timed out after ${effectiveTimeout} ms.` } });
    }, effectiveTimeout);

    child.on('error', (err) => {
      finish({ ok: false, error: { code: 'UNAVAILABLE', message: err.message } });
    });

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      if (Buffer.byteLength(stdout) > 2 * 1024 * 1024) {
        finish({ ok: false, error: { code: 'LIMIT', message: 'SPI provider exceeded 2 MiB output limit.' } });
      }
    });

    child.on('close', () => {
      const line = stdout.split('\n').map((s) => s.trim()).find(Boolean);
      if (!line) {
        return finish({ ok: false, error: { code: 'UNAVAILABLE', message: `SPI provider "${descriptor.id}" produced no output.` } });
      }
      try {
        const parsed = JSON.parse(line);
        if (!isMap(parsed)) {
          return finish({ ok: false, error: { code: 'PROTOCOL', message: 'Invalid SPI response object.' } });
        }
        if (parsed.ok === false) {
          return finish({
            ok: false,
            provider: descriptor.id,
            transport: 'exec',
            error: isMap(parsed.error) ? parsed.error : { code: 'PROVIDER_ERROR', message: 'SPI provider returned ok: false.' },
          });
        }
        return finish({
          ok: true,
          provider: descriptor.id,
          transport: 'exec',
          result: parsed.result ?? parsed,
        });
      } catch {
        return finish({ ok: false, error: { code: 'PROTOCOL', message: 'SPI provider output was not valid JSON.' } });
      }
    });

    child.stdin.on('error', () => {});
    child.stdin.end(payload);
  });
}

async function readDiscoveryState(descriptor, op, params, hasExecFallback) {
  const stateCfg = getTransportConfig(descriptor, 'state');
  if (!isMap(stateCfg) || typeof stateCfg.registryFile !== 'string') return null;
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

  const rawHarnesses = isMap(registry.harnesses) ? registry.harnesses : {};
  const detectedIds = Array.isArray(registry.detectedIds)
    ? registry.detectedIds.filter((id) => typeof id === 'string')
    : Array.isArray(registry.detectedHarnesses)
      ? registry.detectedHarnesses.filter((id) => typeof id === 'string')
      : Object.keys(rawHarnesses).filter((id) => rawHarnesses[id]?.detected === true);

  if (op === 'resolve-homes') {
    const homes = {};
    for (const [id, entry] of Object.entries(rawHarnesses)) {
      if (typeof entry?.configDir === 'string') homes[id] = entry.configDir;
    }
    return { homes, updatedAt: registry.updatedAt ?? null };
  }

  const enriched = {};
  const allIds = new Set([...Object.keys(rawHarnesses), ...detectedIds]);
  for (const id of allIds) {
    const entry = isMap(rawHarnesses[id]) ? rawHarnesses[id] : {};
    let detail = null;
    if (typeof stateCfg.harnessesDir === 'string') {
      detail = await readJsonSafe(join(stateCfg.harnessesDir, `${id}.json`));
    } else if (typeof entry.detailFile === 'string') {
      detail = await readJsonSafe(entry.detailFile);
    }
    if (Object.keys(entry).length || detail) {
      enriched[id] = detail ? { ...entry, ...detail } : { ...entry };
    }
  }

  if (op === 'get-harness') {
    const id = params?.id;
    return { harness: (typeof id === 'string' && enriched[id]) ? enriched[id] : null };
  }
  if (op === 'detect') {
    return {
      detectedIds,
      harnesses: enriched,
      updatedAt: registry.updatedAt ?? null,
    };
  }
  return null;
}

/**
 * Invokes an operation on a resolved provider record across `static`, `state`, and `exec` transports.
 */
export async function invokeProviderRecord(record, op, params = {}, options = {}) {
  const { descriptor } = record;
  const inferredTransport = getTransportConfig(descriptor, 'exec')
    ? 'exec'
    : getTransportConfig(descriptor, 'state')
      ? 'state'
      : getTransportConfig(descriptor, 'static')
        ? 'static'
        : 'exec';
  const routes = Array.isArray(descriptor.opRouting?.[op])
    ? descriptor.opRouting[op]
    : [descriptor.transport ?? inferredTransport];
  const hasExec = routes.includes('exec') || descriptor.transport === 'hybrid';

  for (const transport of routes) {
    if (transport === 'static') {
      const staticCfg = getTransportConfig(descriptor, 'static');
      if (isMap(staticCfg)) {
        const result = Object.hasOwn(staticCfg, op) ? staticCfg[op] : staticCfg;
        return { ok: true, provider: descriptor.id, transport: 'static', result };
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
