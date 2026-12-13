import assert from 'node:assert/strict';
import { Ajv } from 'ajv';

const ajv = new Ajv();
const string = { type: 'string' };
const number = { type: 'number' };
function object<T extends object>(properties: T) {
  return { type: 'object', properties, required: Object.keys(properties) };
}
function list<T extends object>(items: T) {
  return { type: 'array', items, minItems: 1 };
}
function decoder<T>(schema: object): (data: unknown) => T {
  const valid = ajv.compile<T>(schema);
  return data => {
    assert.ok(valid(data), ajv.errorsText(valid.errors));
    return data;
  };
}

interface Run {
  id: string;
  status: string;
  generation: string;
  listeners: [{ origin: string }];
  workloads: { lamp: { generation: string } };
  endpoints: [{ port: number; workload: string; origin: string }];
}
const run = object({
  id: string, status: string, generation: string, listeners: list(object({ origin: string })),
  workloads: object({ lamp: object({ generation: string }) }),
  endpoints: list(object({ port: number, workload: string, origin: string })),
});
export const ready = decoder<Run>(run);
export const listing = decoder<{ runs: [Run, ...Run[]] }>(object({ runs: list(run) }));
interface Check { id: string; status: string; code?: string; actualStatus?: number }
export const checks = decoder<{ id: string; checks: [Check, ...Check[]] }>(object({
  id: string,
  checks: list({ ...object({ id: string, status: string, code: string, actualStatus: number }), required: ['id', 'status'] }),
}));
interface Journal { processes: { state: string }[] }
const journal = object({ processes: { type: 'array', items: object({ state: string }) } });
export const stored = decoder<Journal>(journal);
export const removed = decoder<{ record: Journal }>(object({ record: journal }));
export const logs = decoder<{ text: string }>(object({ text: string }));
interface Failure { code: string; step?: string; message: string; runId?: string }
export const failure = decoder<{ error: Failure }>(object({
  error: { ...object({ code: string, step: string, message: string, runId: string }), required: ['code', 'message'] },
}));
interface Echo { url: string; version: string; method: string; body: string; headers: object }
export const echo = decoder<Echo>(object({ url: string, version: string, method: string, body: string, headers: { type: 'object' } }));
