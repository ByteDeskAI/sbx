import type { Intent, ResourceRequest } from '../run/providers.js';
export interface ReaderRow {
  id: string;
  location: { file: string; line: number; column?: number };
  argv?: string[];
  image?: string;
}
import type { Data, DataObject } from '../compose/yaml.ts';
import type { PluginSession } from './host.ts';
import type { PluginKind, ports } from './protocol.ts';

export type Fields = Readonly<Record<string, string>>;
export type Settings = Readonly<Record<string, string | boolean | number>>;
export type Resource = 'network' | 'volume' | 'container';
interface Engine { engine: Settings }
interface ById extends Engine { id: string }
interface Lookup extends ById { kind: Resource }
export interface LiveObject {
  id: string;
  labels: Fields;
  stamp?: string;
  running?: boolean;
  active?: boolean;
  exitCode?: number;
  health?: string;
}
interface Listener { pid: number; group: number }
export interface Listeners { complete: boolean; listeners: Listener[]; leader?: Listener & { parent: number } }
export interface Output { code: number; stdout: string; stderr: string }
interface Image { reference: string; settings: Settings }
interface Context { directory: string; sha256: string; files: number; bytes: number }
export interface Publish { target: number; protocol: string; host: string; port: number }
export interface Seed {
  op: 'catalog' | 'hasRows' | 'keys' | 'insert';
  phase: 'build' | 'parse';
  settings: DataObject;
  table?: DataObject;
  columns?: string[];
  rows?: Data[];
  output?: Output;
}
export type SeedReply = { argv: string[] } | { tables: DataObject[] } | { hasRows: boolean } |
  { keys: Data[] } | { status: string; rows?: number; sqlstate?: string; constraint?: string } | { failed: string };
type Empty = Record<string, never>;
interface Exchange<Input, Result> { request: Input; reply: Result }
interface Methods {
  read: Exchange<{ files: Fields }, { workloads: ReaderRow[] }>;
  recipes: Exchange<Empty, { recipes: DataObject[] }>;
  identify: Exchange<Engine, { identity: string }>;
  image: Exchange<Engine & { reference: string }, { id: string; volumes: string[] }>;
  plan: Exchange<Engine & { requests: ResourceRequest[] }, { intents: Intent[] }>;
  create: Exchange<Engine & { intent: Intent }, { id: string; stamp?: string }>;
  inspect: Exchange<Lookup, { object: LiveObject | null }>;
  remove: Exchange<Lookup, Empty>;
  start: Exchange<ById, { ports: Publish[] }>;
  state: Exchange<ById, { running: boolean; exitCode: number; health?: string }>;
  exec: Exchange<ById & { argv: readonly string[]; timeoutMs: number }, Output>;
  logs: Exchange<ById, { text: string }>;
  find: Exchange<Engine & { kind: Resource; marks: Fields }, { objects: LiveObject[] }>;
  seed: Exchange<Seed, SeedReply>;
  listeners: Exchange<{ port: number; handle: { guard: number; monitor: number; pid: number } }, Listeners>;
  check: Exchange<{ id: string; status: number; body: string }, { passed: boolean; code?: string; reason?: string }>;
  resolve: Exchange<Image, { id: string }>;
  build: Exchange<Image & { context: Context }, { id: string }>;
}
export type MethodName = keyof Methods;
export interface CallLimits { readonly timeoutMs?: number }
interface Common extends Pick<PluginSession, 'manifest' | 'close' | 'stderr' | 'call'> {
  offers(method: string): boolean;
}
type Operations<K extends PluginKind> = keyof (typeof ports)[K]['methods'] & MethodName;
export type Session<K extends PluginKind> = Common & {
  readonly [M in Operations<K>]: (params: Methods[M]['request'], options?: CallLimits) => Promise<Methods[M]['reply']>;
};
