import type { Evidence, Kind, Tier } from './facts.ts';
import type { Report } from './contracts.ts';
import type { Machine, Tool } from './machine.ts';
import type { Server } from './services.ts';
import type { Data } from '../compose/yaml.ts';

export interface Citation { file: string; line: number; tier: Tier }
interface Port { target: number; evidence?: Citation[]; default?: boolean }
interface Mount { path: string; target: string }
interface Runtime { name: string; wanted?: string; found?: Tool; source?: {file: string; line: number} }
interface Common {
  id: string; item: string; evidence: Citation[]; also: Citation[]; tier: Tier; review: boolean;
  machine: string[]; why: string; runner: 'native' | 'container'; rule: string;
}
interface Generated {key: string; name: string; evidence?: Citation[]}
export interface Service extends Common {
  kind: 'service'; runner: 'container'; generated: Generated[]; database: boolean;
  mount?: never; argv?: never; needs?: never; recipe?: string; image: string; wanted?: string; port?: Port | undefined;
}
export interface App extends Common {
  kind: 'app'; generated?: never; recipe?: never; wanted?: never; path: string; image?: string; needs?: string[]; server?: Server; mount?: Mount;
  runtime?: Runtime; argv?: string[]; unmet?: boolean; port?: Port;
}
export interface Job extends Common {
  kind: 'job'; path: string; owner: string; stage: 'beforeReady'; argv: string[]; needs: string[];
}
export type Item = App | Service | Job;
export interface Binding {
  key: string; service: string; rule: 'env-connection'; tier: Tier; review: boolean;
  evidence: Citation[]; workloads: string[]; why: string;
}
export interface Subject {
  item?: string; kind: string; evidence?: Evidence[]; fact?: Kind; image?: string; runtime?: string;
  wanted?: string | undefined; nearest?: string; mount?: Mount | undefined; found?: string;
  items?: string[]; engine?: string; reason?: string; workload?: string;
}
interface Choice extends Subject {code: string; message: string}
export type Decision = Report['decisions'][number] | Choice;
export interface Reviewed extends Omit<Report, 'decisions'> { decisions: Decision[] }
export interface Match { items: Item[]; environment: Binding[]; decisions: Decision[] }
export interface Row {item: string; proposal: string; evidence: string; tier?: Tier; code?: string}
interface Explanation {item: string; kind: string; runner?: string; rule: string; why: string; facts: Citation[]; machine?: string[]}
export interface Proposal extends Pick<Report, 'tree' | 'app' | 'warnings' | 'agent'> {
  version: 1; apiVersion: string; file: string; draft: string; overlay: Data; proposal: Row[];
  matching: Explanation[]; decisions: Decision[]; unresolved: Decision[]; machine: Machine;
  limits: Pick<Report['limits'], 'hit'>; written?: string;
}
