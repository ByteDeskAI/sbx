import type { Tree } from '../tree.ts';
import type { Machine } from '../wiring/contracts.ts';
import type { Fact, Evidence } from './facts.ts';
import type { Merged, Decision } from './merge.ts';
import type { Limits, Hit, Scan } from './scan.ts';

export interface Request {
  tree?: string | undefined;
  app?: string | undefined;
  envTemplates?: boolean | undefined;
  suggest?: boolean | undefined;
  suggestFiles?: string[] | undefined;
  harness?: string | undefined;
  harnessOrFirstAvailable?: string[] | undefined;
  machine?: Machine | undefined;
  limits?: Partial<Limits>;
  agentLimits?: Partial<import('../agent/acp.ts').Limits> & Partial<Record<'files' | 'fileBytes' | 'totalBytes' | 'facts' | 'timeoutMs', number>>;
}
export interface Warning {
  code: string; message: string; detector?: string; file?: string | undefined; line?: number | undefined;
}
interface Agent {
  type: string;
  tool?: { path: string; sha256: string };
  files: {file: string; bytes: number; truncated: boolean}[];
  refused: {method: string; count: number}[];
  error?: string;
  facts: number;
}
export interface Suggestions { facts: Fact[]; warnings: Warning[]; agent: Agent }
export interface AppDecision {
  code: 'DETECT_CONFLICT'; kind: 'app'; message: string;
  candidates: { path: string; workloads: string[]; evidence: Evidence[] }[];
}
export interface Report {
  version: 1; tree: Tree; app?: string;
  facts: Merged[]; decisions: (Decision | AppDecision)[];
  warnings: Warning[]; skipped: Scan['skipped']; limits: Limits & {hit: Hit[]};
  agent?: Agent;
}

export interface SuggestRequest {
  root: string;
  scan: Scan;
  allow: string[];
  machine: Request['machine'];
  harness: Request['harness'];
  harnessOrFirstAvailable: Request['harnessOrFirstAvailable'];
  limits: Request['agentLimits'];
  signal?: AbortSignal;
}
