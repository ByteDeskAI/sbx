import assert from 'node:assert/strict';
import { Ajv } from 'ajv';
import type { pluginImageSource } from '../src/plugins/image.ts';

const ajv = new Ajv();
const string = { type: 'string' };
function object<T extends object>(properties: T) {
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
interface Scope { source?: string; capability?: string; context?: string; network?: boolean }
export interface Row { kind: string; scope?: Scope }
const capabilities = list({ ...object({ kind: string, scope: {
  type: 'object', properties: { source: string, capability: string, context: string, network: { type: 'boolean' } },
} }), required: ['kind'] });
export const reviewData = decoder<{ reviewId: string; capabilities: Row[] }>(object({ reviewId: string, capabilities }));
export const grantData = decoder<{ grantId: string; capabilities: Row[] }>(object({ grantId: string, capabilities }));

interface Workload extends Pick<Parameters<typeof pluginImageSource>[0], 'id' | 'location'> {
  imageSource: Parameters<typeof pluginImageSource>[0]['imageSource'] & { context?: { sha256: string } };
}
const source = { ...object({ source: string, capability: { enum: ['build', 'pull'] }, context: object({ sha256: string }) }),
  required: ['source'] };
const workload = object({ id: string, location: object({ file: string }), imageSource: source });
interface Plugin { name: string; kind: string; version: string; sha256: string }
interface Plan { workloads: Workload[]; plugins: Plugin[]; capabilities: { containers: { imageSource: object }[] } }
export const imagePlan = decoder<Plan>(object({
  workloads: list(workload), plugins: list(object({ name: string, kind: string, version: string, sha256: string })),
  capabilities: object({ containers: list(object({ imageSource: { type: 'object' } })) }),
}));
export const defaultPlan = decoder<{ workloads: object[] }>(object({ workloads: list({ type: 'object' }) }));
interface BuildRecord {
  method: string; reference: string; settings: { built: string }; entries: string[];
  context: { sha256: string; directory: string }; env: { PATH: string };
}
export const buildRecord = decoder<BuildRecord>(object({
  method: string, reference: string, settings: object({ built: string }), entries: list(string),
  context: object({ sha256: string, directory: string }), env: object({ PATH: string }),
}));
export const fields = decoder<{ method?: string; context?: object }>({
  type: 'object', properties: { method: string, context: { type: 'object' } },
});
interface Call { args: string[]; entries?: string[]; env: { PATH: string; DOCKER_HOST?: string } }
export const call = decoder<Call>({
  ...object({ args: list(string), entries: list(string), env: { ...object({ PATH: string, DOCKER_HOST: string }), required: ['PATH'] } }),
  required: ['args', 'env'],
});
export const imagesByName = decoder<Record<string, string>>({ type: 'object', additionalProperties: string });
