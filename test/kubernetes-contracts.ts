import assert from 'node:assert/strict';
import { Ajv } from 'ajv';
import type { Kubernetes } from '../src/run/kubernetes/contracts.ts';

const ajv = new Ajv();
const string = { type: 'string' };
const number = { type: 'number' };
const boolean = { type: 'boolean' };
const object = { type: 'object' };
const labels = { ...object, additionalProperties: string };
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

export function engine(value: unknown): Kubernetes {
  assert.ok(isKubernetes(value));
  return value;
}
function isKubernetes(value: unknown): value is Kubernetes {
  return !!value && typeof value === 'object' && 'type' in value && value.type === 'kubernetes' &&
    ['pin', 'identify', 'describe', 'close', 'plan', 'inspect', 'find', 'exec', 'start', 'logs', 'state',
      'create', 'image', 'remove', 'forward'].every(key => typeof Reflect.get(value, key) === 'function');
}

export interface Authority { launcher: string; grantStore: string; providers?: import("../src/wiring/bindings.ts").Records }
export interface Context { run: { create(kind: string, name: string, options?: object): Promise<string> } }
export interface Live { stop: AbortController; running: Promise<unknown>; id?: string }
interface Resource { id: string; name: string; kind: string }
interface RecordView { id: string; engine: string; resources: Resource[]; processes: { state: string }[] }
const resource = shape({ id: string, name: string, kind: string });
const record = shape({ id: string, engine: string, resources: list(resource), processes: list(shape({ state: string })) });
export const recorded = decoder<RecordView>(record);
export const loneRun = decoder<{ result: string; record: RecordView }>(shape({ result: string, record }));
interface Pair {
  result: { network: string; volume: string };
  record: RecordView & { providers: { runtime: { executables: object } } };
}
export const pair = decoder<Pair>(shape({
  result: shape({ network: string, volume: string }),
  record: shape({ ...record.properties, providers: shape({ runtime: shape({ executables: object }) }) }),
}));
interface Ready { id: string; status: string; endpoints: { host: string; port: number; target: number }[] }
export const startedData = decoder<Ready>(shape({
  id: string, status: string, endpoints: list(shape({ host: string, port: number, target: number })),
}));
export const reviewData = decoder<{ reviewId: string }>(shape({ reviewId: string }));
export const reviewProviders = decoder<{ reviewId: string; providers: { runtime: object } }>(
  shape({ reviewId: string, providers: shape({ runtime: object }) }));
export const checked = decoder<{ approved: boolean }>(shape({ approved: boolean }));
export const namespaceData = decoder<{ metadata: { uid: string } }>(shape({ metadata: shape({ uid: string }) }));
interface Service { metadata: { name: string }; spec: { type: string; clusterIP: string } }
export const serviceList = decoder<{ items: Service[] }>(shape({
  items: list(shape({ metadata: shape({ name: string }), spec: shape({ type: string, clusterIP: string }) })),
}));
interface Container { securityContext: { privileged: boolean }; ports?: { hostPort?: number }[] }
interface Pod {
  spec: { hostNetwork?: boolean; hostPID?: boolean; hostIPC?: boolean; restartPolicy: string;
    containers: Container[]; volumes?: { hostPath?: object }[] };
}
const container = { ...shape({ securityContext: shape({ privileged: boolean }),
  ports: list({ ...object, properties: { hostPort: number } }) }), required: ['securityContext'] };
export const podList = decoder<{ items: Pod[] }>(shape({ items: list(shape({
  spec: { ...shape({ restartPolicy: string, containers: list(container), hostNetwork: boolean, hostPID: boolean,
    hostIPC: boolean, volumes: list({ ...object, properties: { hostPath: object } }) }), required: ['restartPolicy', 'containers'] },
})) }));
interface Issue { code: string }
const issues = list(shape({ code: string }));
export const failed = decoder<{ issues: Issue[]; runId: string }>(shape({ issues, runId: string }));
export const stoppedData = decoder<{ issues: Issue[]; record: { status: string } }>(shape({
  issues, record: shape({ status: string }),
}));
export const collectedData = decoder<{ results: { issues: Issue[] }[] }>(shape({ results: list(shape({ issues })) }));
export const previewData = decoder<{ candidates: object[] }>(shape({ candidates: list(object) }));
interface Call { verb: string; argv: string[]; stdin: string; env: Record<string, string> }
interface Stored { metadata: { name: string | string[]; uid: string; labels: Record<string, string> } }
interface State {
  calls: Call[]; objects: Record<string, Stored>; clusterUid: string; nodes: object[]; config: object;
  swapBeforeDelete?: boolean; hang?: string;
}
const stored = shape({ metadata: shape({ name: { anyOf: [string, list(string)] }, uid: string, labels }) });
export const stateData = decoder<State>(shape({
  calls: list(shape({ verb: string, argv: list(string), stdin: string, env: labels })),
  objects: { ...object, additionalProperties: stored }, clusterUid: string, nodes: list(object), config: object,
}));
export function lookup(objects: State['objects'], path: string): Stored {
  const item = objects[path];
  assert.ok(item, path);
  return item;
}
interface Policy { podSelector: object; policyTypes: string[]; ingress: object[]; egress: object[] }
export const policyData = decoder<{ spec: Policy }>(shape({ spec: shape({
  podSelector: object, policyTypes: list(string), ingress: list(object), egress: list(object),
}) }));
export const serviceData = decoder<{ spec: { clusterIP: string } }>(shape({ spec: shape({ clusterIP: string }) }));
export const podData = decoder<{ kind: string; spec: { containers: object[] } }>(shape({
  kind: string, spec: shape({ containers: list(object) }),
}));
