import assert from 'node:assert/strict';
import { Ajv } from 'ajv';
import type { DockerApi, ResourceKind } from '../src/run/docker-contracts.ts';

const ajv = new Ajv();
const string = { type: 'string' };
const number = { type: 'number' };
const strings = { type: 'object', additionalProperties: string };
function shape<T extends object>(properties: T) {
  return { type: 'object', properties, required: Object.keys(properties) };
}
function list<T extends object>(items: T) {
  return { type: 'array', items };
}
function decoder<T>(schema: object): (data: unknown) => T {
  const valid = ajv.compile<T>(schema);
  return data => {
    assert.ok(valid(data), ajv.errorsText(valid.errors));
    return data;
  };
}

export interface Body { Name?: string; Labels: object; HostConfig?: { PortBindings: object } }
export const createBody = decoder<Body>({
  ...shape({ Name: string, Labels: strings, HostConfig: shape({ PortBindings: { type: 'object' } }) }), required: ['Labels'],
});
export const filters = decoder<{ id: string[] }>(shape({ id: list(string) }));
export const grantData = decoder<{ policy: { providers: object } }>(shape({ policy: shape({ providers: { type: 'object' } }) }));
export const reviewData = decoder<{ reviewId: string; providers: object }>(shape({ reviewId: string, providers: { type: 'object' } }));
interface Report { instance: string; type: string; status: string; code?: string }
export const testedData = decoder<{ results: Report[] }>(shape({
  results: list({ ...shape({ instance: string, type: string, status: string, code: string }), required: ['instance', 'type', 'status'] }),
}));
interface Instance { type: string; name: string; located: boolean; ports: string[] }
export const listedData = decoder<{ ports: { types: string[] }[]; instances: Instance[] }>(shape({
  ports: list(shape({ types: list(string) })),
  instances: list(shape({ type: string, name: string, located: { type: 'boolean' }, ports: list(string) })),
}));
interface Entry { id: string; name: string; kind: ResourceKind; state: string; token: string; intent: { engine: string } }
interface Journal {
  id: string; storeId: string; generation: string; engine: string; providers: { runtime: object };
  resources: [Entry, Entry, Entry];
}
const entry = shape({ id: string, name: string, kind: { enum: ['network', 'volume', 'container'] },
  state: string, token: string, intent: shape({ engine: string }) });
export const journalData = decoder<Journal>(shape({
  id: string, storeId: string, generation: string, engine: string, providers: shape({ runtime: { type: 'object' } }),
  resources: { ...list(entry), minItems: 3, maxItems: 3 },
}));
interface Config { Binds: string[]; Memory?: number; PidsLimit?: number }
export const workload = decoder<{ body: { HostConfig: Config }; platform?: string }>({
  ...shape({ body: shape({ HostConfig: {
    ...shape({ Binds: list(string), Memory: number, PidsLimit: number }), required: ['Binds'],
  } }), platform: string }), required: ['body'],
});
export const startedData = decoder<{ id: string; status: string; endpoints: Endpoint[] }>(
  shape({ id: string, status: string, endpoints: list(shape({ host: string, port: number })) }));
interface Endpoint { host: string; port: number }
export interface Fixture {
  tree: string; store: string; stop?: AbortController; running?: Promise<unknown>;
  id?: string; ports?: Endpoint[]; journal?: Journal;
}
export function isEngine(value: unknown): value is DockerApi {
  return !!value && typeof value === 'object' && ['identify', 'image', 'create', 'plan', 'close', 'start',
    'inspect', 'state', 'find', 'exec', 'remove', 'logs', 'images'].every(key => typeof Reflect.get(value, key) === 'function');
}

interface Result { record: { id: string }; result: { host: string; target: number }[] }
export const supervised = decoder<Result>(shape({ record: shape({ id: string }), result: list(shape({ host: string, target: number })) }));
export const issues = decoder<{ issues: { code: string }[] }>(shape({ issues: list(shape({ code: string })) }));
interface Stopped { record: { id: string; storeId: string; status: string; resources: Entry[] }; issues: object[] }
export const downData = decoder<Stopped>(shape({
  record: shape({ id: string, storeId: string, status: string, resources: list(entry) }), issues: list({ type: 'object' }),
}));
