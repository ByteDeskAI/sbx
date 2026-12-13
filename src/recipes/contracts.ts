import type { Pin } from '../plugins/store.ts';
import type { Options } from '../plugins/provider.ts';
import type { Catalog } from '../providers/registry.ts';

interface Generated {key: string; bytes: number; encoding: 'hex' | 'base64' | 'base64url'}
type Protocol = 'http' | 'tcp';
type Probe = {kind: 'tcp'; port: number} | {kind: 'http'; port: number; path?: string; status?: number};
export interface Recipe {
  apiVersion: 'recipe/v1alpha1';
  image: string;
  generated: Generated[];
  tags?: string[];
  ports?: {target: number; protocol: Protocol}[];
  probe?: Probe;
  storage?: {target: string}[];
  connection?: Record<string, string>;
  seeder?: string;
}
export interface Located extends Recipe { file?: string; pack?: string }
type Source = 'builtin' | 'repo' | 'pack';
export interface Selected extends Located { source: Source }
export type Layer = [Source, Located[]];
export interface Reader { type: string; recipes(root?: string): Located[] | Promise<Located[]> }
export interface Recipes {
  sources: Source[];
  recipes: Selected[];
  match(image?: string): Selected | undefined;
}
export interface Loaded extends Recipes { plugins: Pin[] }
interface Pack { type: string; plugin: Pin; recipes(): Promise<readonly unknown[]> }
export interface Selection extends Options { packs?: readonly Pack[] }
export interface Request { root?: string; workloads?: Workload[]; plugins?: Selection }
export interface Workload { id: string; image?: string }
interface Summary extends Omit<Selected, 'generated' | 'connection' | 'apiVersion'> {
  generated: string[];
  connection?: string[];
}
interface Match { workload: string; image: string; recipe: string | null; source?: Source }
export interface Report { version: 1; sources: Source[]; recipes: Summary[]; matches: Match[] }
export type Providers = Catalog<Reader>;
