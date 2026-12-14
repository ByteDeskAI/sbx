import assert from 'node:assert/strict';
import { Ajv } from 'ajv';
import type { Server } from 'node:net';
import type { Engine } from '../src/conformance/runtime-contracts.ts';
import type { Runtime } from '../src/plugins/runtime-port.ts';

const ajv = new Ajv();
const string = { type: 'string' };
const boolean = { type: 'boolean' };
const number = { type: 'number' };
const object = { type: 'object' };
function shape<T extends object>(properties: T) {
  return { ...object, properties, required: Object.keys(properties) };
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

interface Report { selectable: boolean; suite?: number; conformance: string; checks: { id: string; status: string; code?: string }[]; skipped: string[] }
export const testedData = decoder<Report>({
  ...shape({ selectable: boolean, suite: number, conformance: string,
    checks: list({ ...shape({ id: string, status: string, code: string }), required: ['id', 'status'] }), skipped: list(string) }),
  required: ['selectable', 'checks', 'skipped', 'conformance'],
});
export const addedData = decoder<{ added: { name: string; version: string; kind: string; sha256: string } }>(
  shape({ added: shape({ name: string, version: string, kind: string, sha256: string }) }));
export const listedData = decoder<{ plugins: { name: string; tested: boolean }[] }>(shape({ plugins: list(shape({ name: string, tested: boolean })) }));
export const errorData = decoder<{ error: { code: string } }>(shape({ error: shape({ code: string }) }));
export const recipes = decoder<{ sources: string[] }>(shape({ sources: list(string) }));
interface Plan {
  inventory: { source: object; workloads: { id: string; command: string[]; location: { line: number } }[] };
  workloads: { id: string; run: string }[];
}
export const explained = decoder<Plan>(shape({
  inventory: shape({ source: object, workloads: list(shape({ id: string, command: list(string), location: shape({ line: number }) })) }),
  workloads: list(shape({ id: string, run: string })),
}));
interface Compiled { plugins?: { name: string; kind: string }[]; jobs?: { seed?: { seeder: string } }[]; checks?: { runner?: string }[] }
export const compiled = decoder<Compiled>({
  ...object, properties: { plugins: list(shape({ name: string, kind: string })),
    jobs: list({ ...object, properties: { seed: shape({ seeder: string }) } }),
    checks: list({ ...object, properties: { runner: string } }) },
});
export interface Capability { kind: string; id?: string | null; scope?: { sha256?: string; runner?: string; kind?: string; version?: string } }
const capabilities = list({ ...object, required: ['kind'], properties: {
  kind: string, id: { anyOf: [string, { type: 'null' }] }, scope: { ...object, properties: { sha256: string, runner: string, kind: string, version: string } },
} });
interface Review { reviewId: string; capabilities: Capability[]; providers?: { runtime?: object } }
export const reviewData = decoder<Review>({ ...shape({ reviewId: string, capabilities, providers: { ...object, properties: { runtime: object } } }),
  required: ['reviewId', 'capabilities'] });
export const approved = decoder<{ approved: boolean; grantId: string; capabilities: Capability[] }>(shape({ grantId: string, approved: boolean, capabilities }));
export const stateData = decoder<{ objects: Record<string, { id: string }> }>(shape({ objects: { ...object, additionalProperties: shape({ id: string }) } }));
interface Entry { id: string; instance?: string; source?: { layer?: string }; status: string }
export const doctorData = decoder<{ prerequisites: Entry[] }>(shape({ prerequisites: list({ ...shape({
  id: string, instance: string, source: { ...object, properties: { layer: string } }, status: string,
}), required: ['id', 'status'] }) }));

interface Failure extends Error { code?: string; plugin?: string; pluginCode?: string; refused?: boolean; location?: { file?: string; line?: number } }
const details = ajv.compile<Failure>({ ...object, properties: {
  code: string, plugin: string, pluginCode: string, refused: boolean, location: { ...object, properties: { file: string, line: number } },
} });
export function failure(value: unknown): Failure {
  assert.ok(value instanceof Error && details(value));
  return value;
}

export function port(server: Server): number {
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return address.port;
}

export function runtimePort(value: unknown): Runtime & Engine {
  function valid(input: unknown): input is Runtime {
    return !!input && typeof input === 'object' && 'type' in input && input.type === 'sample-runtime' &&
      ['identify', 'capabilities', 'plan', 'create', 'start', 'remove', 'inspect', 'find', 'state', 'image', 'exec', 'logs', 'close']
        .every(key => typeof Reflect.get(input, key) === 'function');
  }
  assert.ok(valid(value));
  // The conformance port requires a forward method even when no forwarding capability is advertised.
  assert.ok(!value.capabilities().includes('forward'));
  return Object.assign(value, { forward: async (): Promise<never> => assert.fail('unexpected forward') });

}
