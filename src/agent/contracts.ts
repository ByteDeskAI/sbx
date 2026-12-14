import type { SourceLocation } from '../errors.ts';
import type { Discovery, Reply, Scope } from '../spi/ports.ts';
import type { Answer, Limits } from './acp.ts';

export interface Request extends Scope {
  command?: readonly string[] | undefined;
  target?: string | undefined;
  binding?: string | undefined;
  limits?: Partial<Limits> | undefined;
  prompt: string;
}
export interface Gateway {
  type: string;
  contacts: boolean;
  ask(request: Request): Promise<Answer | Reply>;
}
export interface Verified { command: string[]; tool: { path: string; sha256: string } }
export interface Binding extends Partial<Verified>, Scope {
  gateway: Gateway;
  target?: string;
  binding?: string;
  allow: readonly string[];
  settings: string;
  location?: SourceLocation | undefined;
}
export interface Selection { harness?: string | undefined; harnessOrFirstAvailable?: readonly string[] | string | undefined }
interface Source { id: string; source?: string; settings: string; location?: SourceLocation | undefined }
export type Candidate = Source & (
  (Binding & {available: true}) |
  {available: false; code: string; message: string; gateway?: Gateway; allow?: readonly string[]}
);
export interface Chain { candidates: Candidate[]; discovery: Discovery; settingsPath: string }
