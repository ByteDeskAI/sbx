import type { SourceLocation } from '../errors.ts';
import type { Listener, Workload } from '../plan/contracts.ts';
import type { Scalar, ValueType } from '../plan/overlay.ts';
import { isData } from '../data.ts';
export interface PrivateOutput { directory: string; file: string }
interface Field { field: string; domain: ValueType; location?: SourceLocation }
export type Exports = Record<string, Scalar>;
interface Material { cert: string; key: string; ca: string }
type Fixture = NonNullable<Workload['outputValues']>[string];
import { randomUUID } from 'node:crypto';
import { mkdir, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { confinedPath, readText } from '../files.ts';
import { RunError } from './errors.ts';

const limit = 64 * 1024;

export function fixtureFields(workload: Workload): Fixture[] {
  return Object.values(workload.outputValues ?? {}).filter(({ value }) => value.phase === 'fixture');
}

export async function privateOutput(tmp: string, use: string): Promise<PrivateOutput> {
  const directory = join(tmp, use + '-' + randomUUID());
  await mkdir(directory, { mode: 0o700 });
  return { directory, file: join(directory, 'output.json') };
}

async function exportedValue(root: string, value: unknown, domain: ValueType, location?: SourceLocation): Promise<Scalar> {
  if (domain === 'file') {
    if (typeof value === 'string' && !isAbsolute(value)) return confinedPath(root, join(root, value), 'file', location);
  } else if (domain === 'url') {
    if (typeof value === 'string') {
      const address = new URL(value);
      if (['http:', 'https:'].includes(address.protocol) && !address.username && !address.password) return value;
    }
  } else if (domain === 'port') {
    if (typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 65535) return value;
  } else if ((typeof value === 'string' && domain === 'string' && !value.includes('\0')) ||
      (typeof value === 'number' && domain === 'number' && Number.isFinite(value)) ||
      (typeof value === 'boolean' && domain === 'boolean')) {
    return value;
  }
  throw new TypeError('Invalid export type');
}

async function readOutput(output: PrivateOutput, fields: Field[], exact = false): Promise<Exports> {
  if (await realpath(output.file) !== output.file) throw new TypeError('Invalid export path');
  const raw: unknown = JSON.parse(await readText(output.file, limit));
  if (!isData(raw) || !raw || typeof raw !== 'object' || Array.isArray(raw) ||
      exact && Object.keys(raw).length !== fields.length) throw new TypeError('Invalid export object');
  const entries = await Promise.all(fields.map(async ({ field, domain, location }) => {
    if (!Object.hasOwn(raw, field)) throw new TypeError('Missing export');
    return [field, await exportedValue(output.directory, raw[field], domain, location)] as const;
  }));
  return Object.fromEntries(entries);
}

export async function loadFixture(output: PrivateOutput, workload: Workload, signal: AbortSignal, deadline: AbortSignal): Promise<Exports> {
  const fields = fixtureFields(workload).map(({ value, location }) => ({ ...value, location }));
  try {
    while (true) {
      deadline.throwIfAborted();
      try {
        return await readOutput(output, fields);
      } catch (error) {
        // A fixture without an endpoint may still be starting. A published
        // file is validated immediately.
        if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT' || workload.probe) throw error;
        await delay(40, undefined, { signal: deadline });
      }
    }
  } catch {
    signal.throwIfAborted();
    throw new RunError('FIXTURE_EXPORT', 'The fixture must publish all declared exports with the expected types.',
      { step: workload.id, location: workload.location });
  }
}

export async function listenerTLS(listener: Listener, root: string, output?: PrivateOutput): Promise<Material | undefined> {
  try {
    const { tls } = listener;
    if (tls === 'off') return undefined;
    const fields = ['cert', 'key', 'ca'] as const;
    const files = output ? await readOutput(output, fields.map((field) => ({field, domain: 'file'})), true) : undefined;
    const load = async (field: keyof Material): Promise<string> => {
      const relative = 'cert' in tls ? tls[field] : undefined;
      const path = files ? files[field] : typeof relative === 'string' ? join(root, relative) : undefined;
      if (typeof path !== 'string' || await confinedPath(output?.directory ?? root, path, 'file', listener.location) !== path) {
        throw new TypeError('TLS file path changed');
      }
      return readText(path, limit, listener.location);
    };
    const [cert, key, ca] = await Promise.all([load('cert'), load('key'), load('ca')]);
    return {cert, key, ca};
  } catch {
    throw new RunError('TLS_CONFIG', 'Could not load bounded certificate, key and CA files.',
      { step: listener.id, location: listener.location });
  }
}
