import { Ajv } from 'ajv';
import assert from 'node:assert/strict';

const ajv = new Ajv();
const string = { type: 'string' };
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
interface Failure { code: string; location?: { file: string } }
export const failure = decoder<{ error: Failure }>(shape({ error: {
  ...shape({ code: string, location: shape({ file: string }) }), required: ['code'],
} }));
export const addedData = decoder<{ added: { directory: string } }>(shape({ added: shape({ directory: string }) }));
export const listedData = decoder<{ plugins: { name: string }[] }>(shape({ plugins: list(shape({ name: string })) }));
export const testedData = decoder<{ skipped: string[]; checks: { status: string }[] }>(
  shape({ skipped: list(string), checks: list(shape({ status: string })) }));
interface Plan {
  inventory: { source: object; workloads: { id: string; role: string; location: object }[] };
  workloads: { id: string; run: string }[];
}
export const planData = decoder<Plan>(shape({
  inventory: shape({ source: object, workloads: list(shape({ id: string, role: string, location: object })) }),
  workloads: list(shape({ id: string, run: string })),
}));
export const initData = decoder<{ overlay: { source: object } }>(shape({ overlay: shape({ source: object }) }));
export const hanging = decoder<{ pids: number[]; cwd: string }>(shape({ pids: list({ type: 'integer', minimum: 1 }), cwd: string }));
interface Environment { env: { PATH: string; HOME: string; TMPDIR: string }; cwd: string; entries: string[] }
export const environment = decoder<Environment>(shape({
  env: shape({ PATH: string, HOME: string, TMPDIR: string }), cwd: string, entries: list(string),
}));
const capabilities = list({ ...shape({ kind: string, scope: { ...object, properties: { sha256: string } } }), required: ['kind'] });
interface Review { reviewId: string; capabilities: { kind: string; scope?: { sha256?: string } }[] }
export const reviewData = decoder<Review>(shape({ reviewId: string, capabilities }));
export const approval = decoder<{ grantId: string; approved: boolean; capabilities: Review['capabilities'] }>(
  shape({ grantId: string, approved: { type: 'boolean' }, capabilities }));
export const enrollment = decoder<{ grantId: string }>(shape({ grantId: string }));
