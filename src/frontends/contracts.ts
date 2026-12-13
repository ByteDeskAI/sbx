import type { SourceLocation } from '../errors.ts';
import type { Data } from '../compose/yaml.ts';
import type { Machine } from '../wiring/contracts.ts';
export interface Tool { path: string; sha256: string }
export interface Source { type: string; file: string; sourceSha256: string; renderedSha256: string; tool: Tool }
export interface Rendering { type: string; data: Data; text: string; source: Source }
interface Budget { maxBytes: number; timeoutMs?: number | undefined; signal?: AbortSignal | undefined }
export interface Request extends Budget { root: string; path: string; machine?: Machine }
export interface Files { root: string; file: string; maxBytes: number }
interface Evaluation extends Files, Budget { tool: string; scratch: string; location: SourceLocation }
export interface Command extends Budget {
  type: string; tool: string; args: readonly string[]; cwd: string; env?: NodeJS.ProcessEnv; location?: SourceLocation;
}
export interface Frontend {
  type: string;
  extensions: readonly string[];
  version?: readonly string[];
  render(request: Evaluation): Promise<string>;
}
