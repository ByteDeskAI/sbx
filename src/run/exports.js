import { randomUUID } from 'node:crypto';
import { mkdir, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { confinedPath, readText } from '../files.ts';
import { RunError } from './errors.ts';

const limit = 64 * 1024;

export function fixtureFields(workload) {
  return Object.values(workload.outputValues).filter(({ value }) => value.phase === 'fixture');
}

export async function privateOutput(tmp, use) {
  const directory = join(tmp, use + '-' + randomUUID());
  await mkdir(directory, { mode: 0o700 });
  return { directory, file: join(directory, 'output.json') };
}

async function exportedValue(root, value, domain, location) {
  if (domain === 'file') {
    if (typeof value === 'string' && !isAbsolute(value)) return confinedPath(root, join(root, value), 'file', location);
  } else if (domain === 'url') {
    if (typeof value === 'string') {
      const address = new URL(value);
      if (['http:', 'https:'].includes(address.protocol) && !address.username && !address.password) return value;
    }
  } else if (domain === 'port') {
    if (Number.isInteger(value) && value > 0 && value <= 65535) return value;
  } else if (typeof value === domain && (domain !== 'string' || !value.includes('\0')) &&
      (domain !== 'number' || Number.isFinite(value))) {
    return value;
  }
  throw new TypeError('Invalid export type');
}

async function readOutput(output, fields, exact = false) {
  if (await realpath(output.file) !== output.file) throw new TypeError('Invalid export path');
  const raw = JSON.parse(await readText(output.file, limit));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
      exact && Object.keys(raw).length !== fields.length) throw new TypeError('Invalid export object');
  const entries = await Promise.all(fields.map(async ({ field, domain, location }) => {
    if (!Object.hasOwn(raw, field)) throw new TypeError('Missing export');
    return [field, await exportedValue(output.directory, raw[field], domain, location)];
  }));
  return Object.fromEntries(entries);
}

export async function loadFixture(output, workload, signal, deadline) {
  const fields = fixtureFields(workload).map(({ value, location }) => ({ ...value, location }));
  try {
    while (true) {
      deadline.throwIfAborted();
      try {
        return await readOutput(output, fields);
      } catch (error) {
        // A fixture without an endpoint may still be starting. A published
        // file is validated immediately.
        if (error.code !== 'ENOENT' || workload.probe) throw error;
        await delay(40, undefined, { signal: deadline });
      }
    }
  } catch {
    signal.throwIfAborted();
    throw new RunError('FIXTURE_EXPORT', 'The fixture must publish all declared exports with the expected types.',
      { step: workload.id, location: workload.location });
  }
}

export async function listenerTLS(listener, root, output) {
  try {
    const { tls } = listener;
    if (tls === 'off') return undefined;
    const fields = ['cert', 'key', 'ca'];
    const paths = output
      ? await readOutput(output, fields.map((field) => ({ field, domain: 'file' })), true)
      : Object.fromEntries(fields.map((field) => [field, join(root, tls[field])]));
    return Object.fromEntries(await Promise.all(fields.map(async (field) => {
      if (await confinedPath(output?.directory ?? root, paths[field], 'file', listener.location) !== paths[field]) {
        throw new TypeError('TLS file path changed');
      }
      return [field, await readText(paths[field], limit, listener.location)];
    })));
  } catch {
    throw new RunError('TLS_CONFIG', 'Could not load bounded certificate, key and CA files.',
      { step: listener.id, location: listener.location });
  }
}
