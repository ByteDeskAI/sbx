import { Ajv } from 'ajv';
import assert from 'node:assert/strict';
import type { ResourceKind } from '../src/run/docker-contracts.ts';
import type { Report } from '../src/seed/contracts.ts';
import { openRunStore } from '../src/run/store.ts';

const ajv = new Ajv();
const string = { type: 'string' };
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
const report = shape({ seed: number, tables: list({
  ...shape({ schema: string, table: string, status: string, reason: string, rows: number, sqlstate: string, constraint: string }),
  required: ['schema', 'table', 'status'],
}) });
const seeds = { ...object, additionalProperties: report };
interface Job { status: string; reason?: string }
interface Ready { id: string; jobs?: Record<string, Job>; seeds?: Record<string, Report> }
const job = { ...shape({ status: string, reason: string }), required: ['status'] };
export const readyData = decoder<Ready>({
  ...shape({ id: string, jobs: { ...object, additionalProperties: job }, seeds }), required: ['id'],
});
interface Resource { id: string; kind: ResourceKind; token: string; name: string; logical: string }
interface RecordView {
  id: string; generation: string; storeId: string; resources: Resource[]; processes: { pid: number; state: string }[];
  summary?: { seeds?: Record<string, Report> };
}
const resource = shape({ id: string, kind: { enum: ['container', 'volume', 'network'] }, token: string, name: string, logical: string });
const record = { ...shape({
  id: string, generation: string, storeId: string, resources: list(resource), processes: list(shape({ pid: number, state: string })),
  summary: { ...object, properties: { seeds } },
}), required: ['id', 'generation', 'storeId', 'resources', 'processes'] };
const recordData = decoder<RecordView>(record);
export const stopped = decoder<{ record: RecordView; issues: object[] }>(shape({ record, issues: list(object) }));
export const downData = decoder<{ issues: object[] }>(shape({ issues: list(object) }));
interface Journal { read(id: string): Promise<unknown>; workPath(id: string): string }
function journal(value: unknown): value is Journal {
  return !!value && typeof value === 'object' && 'read' in value && typeof value.read === 'function' &&
    'workPath' in value && typeof value.workPath === 'function';
}
export async function openJournal(store: string): Promise<Journal> {
  const value: unknown = await openRunStore(store);
  assert.ok(journal(value));
  return value;
}
export async function readRecord(store: string, id: string): Promise<RecordView> {
  return recordData(await (await openJournal(store)).read(id));
}
interface Capability { kind: string; id?: unknown; scope?: unknown }
interface Review { reviewId: string; capabilities: Capability[] }
export const reviewData = decoder<Review>(shape({ reviewId: string,
  capabilities: list(shape({ kind: string })) }));
interface Seed { database?: string; seeder?: string; file?: string; schemas?: string[]; rows?: number; user?: string; name?: string }
const seed = { ...object, properties: { database: string, seeder: string, file: string, schemas: list(string), rows: number } };
const seedData = decoder<Seed>(seed);
export function scope(value: unknown): Seed {
  return seedData(reviewData(value).capabilities.find(item => item.kind === 'seed')?.scope);
}
interface Plan { jobs: [{ seed: Seed }, ...object[]] }
export const planData = decoder<Plan>(shape({ jobs: { ...list(shape({ seed })), minItems: 1 } }));
export const capabilityData = decoder<{ capabilities: Plan }>(shape({ capabilities: shape({
  jobs: { ...list(shape({ seed })), minItems: 1 },
}) }));
export const populateData = decoder<{ jobs: { id: string; seed?: Seed }[] }>(shape({
  jobs: list({ ...shape({ id: string, seed }), required: ['id'] }),
}));
export const logData = decoder<{ text: string }>(shape({ text: string }));
export const errorData = decoder<{ error: { code: string } }>(shape({ error: shape({ code: string }) }));
export interface Login { email: string; username: string; password: string }
export const loginData = decoder<{ id: string; identities: { lark: Login } }>(shape({
  id: string, identities: shape({ lark: shape({ email: string, username: string, password: string }) }),
}));
export const counts = decoder<{ login: number; keepcase: number; docket: number[] }>(
  shape({ login: number, keepcase: number, docket: list(number) }));
export interface SeedRequest { marks: Record<string,string>; env?: Record<string, string>; endpoints?: { target: number }[] }
export interface Active { id: string; labels: Record<string,string>; running: boolean; request: Omit<SeedRequest, 'marks'> }
