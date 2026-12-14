import { realpath, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { listRuns, type RunQuery, type PublicRun } from '../run/query.ts';
import { defaultRunStore } from '../stores.ts';

interface ContextItem {
  readonly id: 'sbx-active-runs';
  readonly priority: 80;
  readonly tokens: number;
  readonly markdown: string;
}
export interface ContextResult { readonly items: readonly ContextItem[] }
export interface ContextServices { readonly store?: string; readonly query?: RunQuery }
export interface ContextOptions extends ContextServices {
  readonly repoRoot?: string | null;
  readonly workspaceRoot?: string | null;
  readonly maxTokens?: number;
}
interface Envelope { readonly spi: '0.2'; readonly id: string; readonly provider: 'sbx-context' }
interface Pong { readonly pong: true }
type ErrorCode = 'INVALID_PARAMS' | 'UNSUPPORTED_OP';
interface ContextError { readonly code: ErrorCode; readonly message: string; readonly retryable: false }
export type ContextReply = Envelope & (
  | { readonly ok: true; readonly result: ContextResult | Pong }
  | { readonly ok: false; readonly error: ContextError }
);

function port(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 65535;
}

function gateway(value: unknown): string[] {
  if (!value || typeof value !== 'object' || !('id' in value) || typeof value.id !== 'string' ||
      !/^[\w.-]+$/.test(value.id) || !('origin' in value) || typeof value.origin !== 'string') return [];
  const match = /^https?:\/\/127\.0\.0\.1:([0-9]+)$/.exec(value.origin);
  return match && port(Number(match[1])) ? [value.id + '=' + value.origin] : [];
}

function endpoint(value: unknown): string[] {
  if (!value || typeof value !== 'object' || !('host' in value) || value.host !== '127.0.0.1' ||
      !('port' in value) || !port(value.port) || !('protocol' in value) ||
      (value.protocol !== 'tcp' && value.protocol !== 'udp')) return [];
  const target = 'target' in value && port(value.target) ? '->' + value.target : '';
  return ['127.0.0.1:' + value.port + target + '/' + value.protocol];
}

function describe(run: PublicRun): string {
  const base = '- Run `' + run.id + '` (' + run.status + ')';
  if (run.status !== 'ready' && run.status !== 'degraded') return base;
  const listeners = Array.isArray(run.listeners) ? run.listeners.flatMap(gateway) : [];
  const endpoints = Array.isArray(run.endpoints) ? run.endpoints.flatMap(endpoint) : [];
  return base + (listeners.length ? ' | gateway: ' + listeners.join(', ') : '') +
    (endpoints.length ? ' | ports: ' + endpoints.join(', ') : '');
}

export async function provideWorkspaceContext(options: ContextOptions = {}): Promise<ContextResult> {
  const { store = defaultRunStore(), repoRoot, workspaceRoot, maxTokens = 400, query = listRuns } = options;
  if (!Number.isSafeInteger(maxTokens) || maxTokens < 0) throw new TypeError('Invalid context budget');
  const root = repoRoot ?? workspaceRoot;
  if (!root || !isAbsolute(root) || maxTokens === 0) return { items: [] };
  try {
    const tree = await realpath(root);
    if (!(await stat(tree)).isDirectory() || (workspaceRoot && await realpath(workspaceRoot) !== tree)) return { items: [] };
    const listing = await query({ store, tree });
    const active = listing.runs.filter((run) => run.tree === tree &&
      ['starting', 'ready', 'degraded', 'unknown'].includes(run.status)).slice(0, 4);
    if (!active.length) return { items: [] };
    const text = ['### Active `sbx` Sandboxes', ...active.map(describe)].join('\n');
    const markdown = text.slice(0, Math.min(maxTokens, 4000) * 4);
    return { items: [{ id: 'sbx-active-runs', priority: 80, tokens: Math.ceil(Buffer.byteLength(markdown) / 4), markdown }] };
  } catch {
    return { items: [] };
  }
}

function envelope(id: string): Envelope {
  return { spi: '0.2', provider: 'sbx-context', id };
}

export async function handleContextProviderRequest(raw: string, services: ContextServices = {}): Promise<ContextReply> {
  let id = 'invalid';
  const fail = (message: string, code: ErrorCode = 'INVALID_PARAMS'): ContextReply =>
    ({ ...envelope(id), ok: false, error: { code, message, retryable: false } });
  let request: unknown;
  try { request = JSON.parse(raw); } catch { return fail('Expected one JSON request.'); }
  if (!request || typeof request !== 'object' || !('id' in request) ||
      typeof request.id !== 'string' || !request.id.trim()) return fail('Missing request ID.');
  id = request.id;
  if (!('spi' in request) || request.spi !== '0.2' || !('contract' in request) ||
      request.contract !== 'context-provider@1' || !('op' in request)) return fail('Invalid context envelope.');
  if (request.op === 'spi.ping') return { ...envelope(id), ok: true, result: { pong: true } };
  if (request.op !== 'collect') return fail('Unsupported context operation.', 'UNSUPPORTED_OP');
  const params = 'params' in request ? request.params : {};
  if (!params || typeof params !== 'object' || Array.isArray(params)) return fail('Expected context parameters.');
  const repoRoot = 'repoRoot' in params ? params.repoRoot : null;
  const workspaceRoot = 'workspaceRoot' in params ? params.workspaceRoot : null;
  const maxTokens = 'maxTokens' in params ? params.maxTokens : 400;
  if ((repoRoot !== null && typeof repoRoot !== 'string') ||
      (workspaceRoot !== null && typeof workspaceRoot !== 'string') ||
      ('harness' in params && params.harness !== null && typeof params.harness !== 'string') ||
      typeof maxTokens !== 'number' || !Number.isSafeInteger(maxTokens) || maxTokens < 0) return fail('Invalid context parameters.');
  const result = await provideWorkspaceContext({ ...services, repoRoot, workspaceRoot, maxTokens });
  return { ...envelope(id), ok: true, result };
}
