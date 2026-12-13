import { randomUUID } from 'node:crypto';
import { link, lstat, mkdir, open, readdir, realpath, rename, rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DiscoveryError } from '../errors.js';
import { isWithin, readText } from '../files.js';
import { ownedDirectory, sameIdentity } from '../trust/identity.js';
import { RunError } from './errors.js';
import { validateVolume } from './volume-registry.js';

export const runVersion = 1;
export const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export const kinds = ['network', 'volume', 'container'];
export const states = ['starting', 'ready', 'degraded', 'unknown', 'stopping', 'stopped', 'failed'];
export const validId = (id) => typeof id === 'string' && uuidPattern.test(id);

const stem = 'workbench-run';
export const objectName = (run, resource) => `${stem}-${run.id}-${resource.token}`;
export const marks = (run, resource) => ({
  'io.sandbox.store': run.storeId,
  'io.sandbox.run': run.id,
  'io.sandbox.generation': run.generation,
  'io.sandbox.object': resource.token,
});

const maxBytes = 1024 * 1024;
const invalidRecord = () => new RunError('RUN_RECORD_INVALID', 'The run journal is invalid or belongs to another store.');
const invalidStore = () => new DiscoveryError('RUN_STORE', 'Use an operator-owned run directory with mode 0700 outside the checkout and grant store.');

async function inspectPrivateFile(path, maxLinks = 1) {
  const info = await lstat(path);
  if (!info.isFile() || info.nlink > maxLinks || info.uid !== process.getuid() || (info.mode & 0o777) !== 0o600) {
    throw invalidRecord();
  }
}

async function readJSON(path, maxLinks) {
  try {
    await inspectPrivateFile(path, maxLinks);
    return JSON.parse(await readText(path, maxBytes));
  } catch (error) {
    if (error instanceof SyntaxError || ['ELOOP', 'FILE_LIMIT', 'INVALID_FILE'].includes(error.code)) throw invalidRecord();
    throw error;
  }
}

async function atomicJSON(directory, target, value, exclusive = false) {
  const data = JSON.stringify(value, null, 2) + '\n';
  if (Buffer.byteLength(data) > maxBytes) throw new RunError('RUN_RECORD_LIMIT', 'The run journal exceeds its size limit.');
  const pending = join(directory, `.pending-${randomUUID()}`);
  const file = await open(pending, 'wx', 0o600);
  try {
    try {
      await file.chmod(0o600);
      await file.writeFile(data);
      await file.sync();
    } finally {
      await file.close();
    }
    if (exclusive) {
      await link(pending, target);
      await rm(pending);
    } else {
      await rename(pending, target);
    }
    const parent = await open(directory, 'r');
    try {
      await parent.sync();
    } finally {
      await parent.close();
    }
  } finally {
    await rm(pending, { force: true });
  }
}

export function isProcessIdentity(value) {
  return Number.isSafeInteger(value?.pid) && value.pid > 0 &&
    typeof value.start === 'string' && value.start.length > 0 && value.start.length <= 512;
}

const isMap = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

function validResource(run, resource) {
  return resource && kinds.includes(resource.kind) && validId(resource.token) &&
    resource.name === objectName(run, resource) && typeof resource.logical === 'string' &&
    ['intent', 'recorded', 'removed'].includes(resource.state) &&
    (resource.state === 'intent' ? resource.id === undefined : typeof resource.id === 'string' && resource.id.length > 0) &&
    (resource.stamp === undefined || typeof resource.stamp === 'string') &&
    // What the engine planned to create. A record written before engines planned has none.
    (resource.intent === undefined || isMap(resource.intent));
}

// What a run keeps of the provider bound to one port. A record written before providers were journaled has none.
const validProvider = (entry) => isMap(entry) && typeof entry.instance === 'string' && entry.instance.length > 0 &&
  typeof entry.type === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(entry.type) &&
  (entry.version === null || typeof entry.version === 'string') && isMap(entry.options) &&
  Object.values(entry.options).every((value) => ['string', 'number', 'boolean'].includes(typeof value)) &&
  // The programs the provider starts, as pinned at `up`. Cleanup hashes each again before it uses it.
  (entry.executables === undefined || (isMap(entry.executables) && Object.values(entry.executables).every((pin) =>
    isMap(pin) && typeof pin.path === 'string' && isAbsolute(pin.path) && /^[a-f0-9]{64}$/.test(pin.sha256 ?? ''))));
const validProviders = (providers) => providers === undefined || (isMap(providers) &&
  Object.entries(providers).every(([port, entry]) => ['runtime', 'processes'].includes(port) && validProvider(entry)));

function checkRecord(run, id, storeId) {
  if (run?.version !== runVersion || run.id !== id || run.storeId !== storeId ||
      !validId(run.generation) || typeof run.tree !== 'string' || !isAbsolute(run.tree) ||
      !states.includes(run.status) || !Number.isFinite(run.createdAt) ||
      (run.expiresAt !== null && !Number.isFinite(run.expiresAt)) ||
      (run.managed !== undefined && typeof run.managed !== 'boolean') ||
      (run.expireWhenTreeVanishes !== undefined && typeof run.expireWhenTreeVanishes !== 'boolean') ||
      (run.engine !== null && (typeof run.engine !== 'string' || !run.engine)) || !validProviders(run.providers) ||
      (run.volumeKeys !== undefined && (!Array.isArray(run.volumeKeys) ||
        !run.volumeKeys.every((key) => typeof key === 'string' && /^[a-f0-9]{64}$/.test(key)))) ||
      !Array.isArray(run.resources) || !run.resources.every((resource) => validResource(run, resource)) ||
      (run.resources.length > 0 && run.engine === null) ||
      !Array.isArray(run.processes) || !run.processes.every((item) => isProcessIdentity(item) &&
        ['recorded', 'removed'].includes(item.state))) {
    throw invalidRecord();
  }
  return run;
}

/**
 * @template T
 * @param {string} lockPath @param {() => Promise<T>} effect @returns {Promise<T>}
 */
async function withLock(lockPath, effect) {
  await inspectPrivateFile(lockPath);
  // A transaction holds the OS lock across awaits. The OS releases it when the process dies.
  const db = new DatabaseSync(lockPath);
  try {
    try {
      db.exec('BEGIN IMMEDIATE');
    } catch (error) {
      if (error.errcode === 5 || error.errcode === 6) throw new RunError('RUN_BUSY', 'The run is being changed.');
      throw error;
    }
    return await effect();
  } finally {
    db.close();
  }
}

export async function openRunStore(input, { initialize = false, create = false, roots = [] } = {}) {
  if (typeof input !== 'string' || !isAbsolute(input)) throw invalidStore();
  if (initialize && create) {
    const parent = await ownedDirectory(dirname(input), 'RUN_STORE');
    const candidate = join(parent.path, basename(input));
    if (roots.some((root) => isWithin(root, candidate) || isWithin(root, resolve(input)))) throw invalidStore();
    await mkdir(candidate, { mode: 0o700 }).catch((error) => {
      if (error.code !== 'EEXIST') throw error;
    });
  }
  const directory = await ownedDirectory(input, 'RUN_STORE');
  const path = directory.path;
  const info = await lstat(input);
  if (!info.isDirectory() || (info.mode & 0o777) !== 0o700 ||
      roots.some((root) => isWithin(root, path) || isWithin(root, resolve(input)))) throw invalidStore();
  const marker = join(path, '.store.json');

  let metadata;
  try {
    try {
      // Initializers publish the marker with link(2), briefly leaving a second link.
      metadata = await readJSON(marker, 2);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      if (initialize) {
        try {
          await atomicJSON(path, marker, { version: runVersion, id: randomUUID(), directory }, true);
        } catch (createError) {
          if (createError.code !== 'EEXIST') throw createError;
        }
        metadata = await readJSON(marker, 2);
      }
    }
  } catch (error) {
    if (error.code === 'RUN_RECORD_INVALID') throw invalidStore();
    throw error;
  }
  if (metadata !== undefined && (metadata?.version !== runVersion || !validId(metadata.id) ||
      !sameIdentity(metadata.directory, directory))) throw invalidStore();
  const storeId = metadata?.id;
  const base = (id) => {
    if (!validId(id)) throw new DiscoveryError('INVALID_RUN_ID', 'Provide an opaque run ID.');
    return join(path, id);
  };

  async function identitiesPath(id) {
    const work = base(id) + '.work';
    const info = await lstat(work);
    if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o777) !== 0o700) {
      throw invalidRecord();
    }
    return join(work, 'identities.json');
  }

  return {
    id: storeId,
    async volumeKeys() {
      if (!storeId) return [];
      return (await readdir(path)).filter((name) => /^volume-[a-f0-9]{64}\.json$/.test(name))
        .map((name) => name.slice(7, -5)).sort();
    },
    /**
     * @template T
     * @param {string} key
     * @param {(journal: import('./volume-registry.js').VolumeJournal) => Promise<T>} effect
     * @returns {Promise<T>}
     */
    async withVolume(key, effect) {
      if (!storeId || !/^[a-f0-9]{64}$/.test(key)) throw invalidStore();
      const target = join(path, 'volume-' + key + '.json');
      const lock = target + '.lock';
      try {
        const file = await open(lock, 'wx', 0o600);
        await file.close();
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
      return withLock(lock, async () => effect({
        async read() {
          try {
            const record = validateVolume(key, await readJSON(target));
            if (record.store !== storeId) throw invalidRecord();
            return record;
          } catch (error) {
            if (error.code === 'ENOENT') return null;
            throw error;
          }
        },
        async forget() {
          await rm(target);
          const directory = await open(path, 'r');
          try { await directory.sync(); } finally { await directory.close(); }
        },
        async save(record) {
          if (record.store !== storeId) throw invalidRecord();
          await atomicJSON(path, target, validateVolume(key, record));
        },
      }));
    },
    logPath: (id) => base(id) + '.log',
    eventsPath: (id) => base(id) + '.events.jsonl',
    workPath: (id) => base(id) + '.work',
    async saveIdentities(id, identities) {
      const target = await identitiesPath(id);
      return atomicJSON(dirname(target), target, identities, true);
    },
    async readIdentities(id) {
      return readJSON(await identitiesPath(id));
    },
    async removeIdentities(id) {
      try {
        await rm(await identitiesPath(id), { force: true });
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    },
    async stopRequested(id) {
      try {
        await inspectPrivateFile(base(id) + '.stop');
        return true;
      } catch (error) {
        if (error.code === 'ENOENT') return false;
        throw error;
      }
    },
    async requestStop(id) {
      const file = await open(base(id) + '.stop', 'wx', 0o600).catch((error) => {
        if (error.code !== 'EEXIST') throw error;
      });
      if (file) {
        try {
          await file.chmod(0o600);
        } finally {
          await file.close();
        }
      }
    },
    async ids() {
      const entries = await readdir(path);
      const ids = entries.filter((name) => name.endsWith('.json') && validId(name.slice(0, -5)))
        .map((name) => name.slice(0, -5)).sort();
      if (!storeId && ids.length) throw invalidRecord();
      return ids;
    },
    async read(id) {
      const target = base(id) + '.json';
      try {
        return checkRecord(await readJSON(target), id, storeId);
      } catch (error) {
        if (error.code === 'ENOENT') throw new DiscoveryError('RUN_NOT_FOUND', 'No run with that ID exists in this store.');
        throw error;
      }
    },
    save(run) {
      return atomicJSON(path, base(run.id) + '.json', checkRecord(run, run.id, storeId));
    },
    async lock(id, effect, create = false) {
      const lockPath = base(id) + '.lock';
      if (create) {
        const f = await open(lockPath, 'wx', 0o600);
        try {
          await f.chmod(0o600);
        } finally {
          await f.close();
        }
      }
      return withLock(lockPath, effect);
    },
  };
}

export async function selectRun(store, tree, id) {
  if (id !== undefined) {
    const record = await store.read(id);
    if (record.tree !== tree) throw new DiscoveryError('RUN_TREE_MISMATCH', 'The run belongs to a different tree.');
    return record;
  }
  let selected;
  for (const candidate of await store.ids()) {
    const record = await store.read(candidate);
    if (record.tree !== tree || ['stopped', 'failed'].includes(record.status)) continue;
    if (selected) throw new DiscoveryError('RUN_AMBIGUOUS', 'Several runs match this tree. Use ls to find and provide a run ID.');
    selected = record;
  }
  if (!selected) throw new DiscoveryError('RUN_NOT_FOUND', 'No active run matches this tree. Provide an ID to select a recorded run.');
  return selected;
}

export async function scopedTree(tree) {
  const path = resolve(tree ?? process.cwd());
  try {
    return await realpath(path);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return path;
    throw error;
  }
}
