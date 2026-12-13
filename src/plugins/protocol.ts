import type { MethodName } from './methods.ts';
import { Ajv, type ValidateFunction } from 'ajv';
import schema from '../../schema/plugin-protocol-v1.json' with { type: 'json' };

const ajv = new Ajv({ allErrors: true, ownProperties: true, strict: true, strictRequired: false, strictTypes: false });
ajv.addSchema(schema);
interface Hello { readonly protocolVersion: number; readonly name: string; readonly methods: string[] }
interface RpcError { readonly code: number; readonly message: string }
interface Response {
  readonly jsonrpc: '2.0';
  readonly id: number;
  readonly result?: unknown;
  readonly error?: RpcError;
}

function definition<T>(name: string): ValidateFunction<T> {
  const validate = ajv.getSchema<T>(`${schema.$id}#/definitions/${name}`);
  if (!validate) throw new Error('Missing plugin schema ' + name);
  return validate;
}
export const validResponse = definition<Response>('response');
export const validInitialize = definition<Hello>('initialize');

type Definition = keyof typeof schema.definitions;
type Published = { [K in Definition]: `${K}Request` extends Definition ? K : never }[Definition];
export interface Method {
  readonly validate: ValidateFunction<unknown>;
  readonly request: ValidateFunction<unknown>;
  readonly optional?: boolean;
}
interface Port<M extends MethodName & Published> {
  readonly port: string;
  readonly methods: Readonly<Partial<Record<M, Method>>>;
}
function row<const M extends MethodName & Published>(port: string, required: readonly M[], optional: readonly M[] = []): Port<M> {
  const methods: Partial<Record<M, Method>> = {};
  for (const name of [...required, ...optional]) {
    methods[name] = Object.freeze({
      validate: definition<unknown>(name), request: definition<unknown>(name + 'Request'),
      ...(optional.includes(name) && { optional: true }),
    });
  }
  return Object.freeze({ port, methods: Object.freeze(methods) });
}

// One row per plug-in kind: the port it fills and the methods the core calls. Opening another port
// to plug-ins means adding its schemas to schema/plugin-protocol-v1.json and its row here.
export const ports = Object.freeze({
  reader: row('source reader', ['read']),
  'recipe-pack': row('recipe', ['recipes']),
  runtime: row('runtime', ['identify', 'plan', 'create', 'inspect', 'remove'], ['image', 'start', 'state', 'exec', 'logs', 'find']),
  seeder: row('seeder', ['seed']),
  evidence: row('evidence', ['listeners']),
  check: row('check', ['check']),
  image: row('image source', ['resolve'], ['build']),
});

export type PluginKind = keyof typeof ports;
