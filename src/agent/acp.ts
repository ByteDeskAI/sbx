import type { LineLimits } from '../plugins/lines.ts';

export interface Limits extends LineLimits { replyBytes: number; requests: number; startMs: number; promptMs: number }
export interface Prompt { command: readonly string[]; prompt: string; limits?: Partial<Limits> | undefined; signal?: AbortSignal | undefined }
interface Refusal { method: string; count: number }
export interface Answer { text: string; stopReason: string; refused: Refusal[] }
interface Calls {
  initialize: {protocolVersion: number; clientCapabilities: {fs: {readTextFile: false; writeTextFile: false}; terminal: false}; clientInfo: {name: string; version: string}};
  'session/new': {cwd: string; mcpServers: never[]};
  'session/prompt': {sessionId: string; prompt: {type: 'text'; text: string}[]};
}
interface Pending {method: keyof Calls; timer: NodeJS.Timeout; resolve(value: unknown): void; reject(error: Error): void}
interface RejectOption { optionId: string; kind: 'reject_once' | 'reject_always' }
function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.hasOwn(value, key)
    ? Reflect.get(value, key) : undefined;
}
function isReject(value: unknown): value is RejectOption {
  const kind = field(value, 'kind');
  return typeof field(value, 'optionId') === 'string' && (kind === 'reject_once' || kind === 'reject_always');
}
import { commandName } from '../branding.ts';
import { DiscoveryError } from '../errors.ts';
import { startLines } from '../plugins/lines.ts';

/** The Agent Client Protocol major version this client speaks. */
export const acpVersion = 1;

export const agentLimits = Object.freeze({
  messageBytes: 256 * 1024, // one line from the agent
  outputBytes: 2 * 1024 * 1024, // everything the agent writes to stdout
  stderrBytes: 16 * 1024,
  replyBytes: 64 * 1024, // the message text that is kept
  requests: 32, // what the agent may ask of the client before the session ends
  startMs: 10_000, promptMs: 60_000, shutdownMs: 1_000,
});


const methodName = (method: string) => (/^[a-z_]+(?:\/[a-z_]+)*$/.test(method) && method.length <= 64 ? method : 'other');

/**
 * Sends one text prompt to an ACP agent and returns the text it answered with.
 *
 * sbx is the client. It starts the agent with the same process rules as a plug-in and speaks
 * JSON-RPC 2.0 lines on its stdio: `initialize`, `session/new`, `session/prompt`. It declares no
 * file system and no terminal capability. Whatever the agent asks of the client is refused: a
 * permission request is rejected, and any other request, such as `fs/read_text_file` or
 * `terminal/create`, gets a JSON-RPC error. Only `agent_message_chunk` text is kept.
 *
 */
export async function promptAgent({ command: [executable, ...args], prompt, limits: overrides, signal }: Prompt): Promise<Answer> {
  const limits = { ...agentLimits, ...overrides };
  signal?.throwIfAborted();
  const refused: Refusal[] = [];
  const error = (code: string, message: string, details?: object) =>
    Object.assign(new DiscoveryError('AGENT_' + code, `The agent ${message}`), { refused, ...details });
  if (!executable) throw error('START', 'has no executable.');
  const pending = new Map<number, Pending>();
  const chunks: string[] = [];
  let replyBytes = 0;
  let asked = 0;
  let nextId = 1;
  let sessionId: string | undefined;

  // The agent is the one asking here. Nothing it asks for is given.
  function refuse(id: unknown, method: string, params: unknown) {
    if (typeof id !== 'string' && !(typeof id === 'number' && Number.isInteger(id))) {
      return lines.end(error('PROTOCOL', 'sent a request without a usable id.'));
    }
    const name = methodName(method);
    const row = refused.find((entry) => entry.method === name);
    if (row) row.count += 1;
    else refused.push({ method: name, count: 1 });
    if ((asked += 1) > limits.requests) {
      return lines.end(error('LIMIT', `made more than ${limits.requests} requests of the client.`));
    }
    if (method !== 'session/request_permission') {
      return lines.send({ id, error: { code: -32601, message: 'Method not found' } });
    }
    const options = field(params, 'options');
    const reject = Array.isArray(options) ? options.find(isReject) : undefined;
    // With no way to say no, the request is cancelled.
    const outcome = reject ? { outcome: 'selected', optionId: reject.optionId } : { outcome: 'cancelled' };
    return lines.send({ id, result: { outcome } });
  }

  function notified(method: string, params: unknown): void {
    const update = field(params, 'update');
    const content = field(update, 'content');
    const text = field(content, 'text');
    if (method !== 'session/update' || !sessionId || field(params, 'sessionId') !== sessionId ||
        field(update, 'sessionUpdate') !== 'agent_message_chunk' || field(content, 'type') !== 'text' || typeof text !== 'string') return;
    replyBytes += Buffer.byteLength(text);
    if (replyBytes > limits.replyBytes) {
      return lines.end(error('LIMIT', `answered with more than ${limits.replyBytes} bytes of text.`));
    }
    chunks.push(text);
  }

  function receive(message: unknown): void {
    if (!message || typeof message !== 'object' || field(message, 'jsonrpc') !== '2.0') {
      return lines.end(error('PROTOCOL', 'sent a message that is not JSON-RPC 2.0.'));
    }
    const id = field(message, 'id');
    const method = field(message, 'method');
    const params = field(message, 'params');
    if (typeof method === 'string') {
      if (id === undefined) notified(method, params);
      else refuse(id, method, params);
      return;
    }
    if (typeof id !== 'number') return lines.end(error('PROTOCOL', 'sent a response without a numeric id.'));
    const call = pending.get(id);
    if (!call || Object.hasOwn(message, 'result') === Object.hasOwn(message, 'error')) {
      return lines.end(error('PROTOCOL', 'sent a response the client did not ask for.'));
    }
    pending.delete(id);
    clearTimeout(call.timer);
    if (!Object.hasOwn(message, 'error')) return call.resolve(field(message, 'result'));
    // The agent's own error text is not repeated: it could carry anything.
    const code = field(field(message, 'error'), 'code');
    const rpcCode = typeof code === 'number' && Number.isInteger(code) ? code : undefined;
    call.reject(error('ERROR', `refused ${call.method}.`, { rpcCode }));
  }
  function ended(reason: Error) {
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(reason);
    }
    pending.clear();
  }

  const lines = await startLines(executable, args, { prefix: `${commandName}-agent-`, limits, error, receive, ended });
  const abort = () => lines.end(error('ABORTED', 'was stopped because the operation was cancelled.'));
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();

  function request<K extends keyof Calls>(method: K, params: Calls[K], timeoutMs: number): Promise<unknown> {
    if (!lines.open()) return Promise.reject(lines.failure() ?? error('EXITED', 'was already closed.'));
    return new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => lines.end(error('TIMEOUT', `did not answer ${method} within ${timeoutMs} ms.`)), timeoutMs);
      pending.set(id, { method, resolve, reject, timer });
      lines.send({ id, method, params });
    });
  }

  try {
    const hello = await request('initialize', {
      protocolVersion: acpVersion,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: commandName, version: String(acpVersion) },
    }, limits.startMs);
    const version = field(hello, 'protocolVersion');
    if (typeof version !== 'number' || !Number.isInteger(version)) {
      throw error('RESPONSE', 'sent an initialize reply with no protocol version.');
    }
    if (version !== acpVersion) {
      throw error('VERSION', `speaks ACP version ${version}. This ${commandName} speaks version ${acpVersion}.`);
    }
    // The session's directory is the agent's own empty one. No MCP server is offered.
    const opened = await request('session/new', { cwd: lines.home, mcpServers: [] }, limits.startMs);
    const openedId = field(opened, 'sessionId');
    if (typeof openedId !== 'string' || !openedId) {
      throw error('RESPONSE', 'sent a session/new reply with no session ID.');
    }
    sessionId = openedId;
    const turn = await request('session/prompt', { sessionId, prompt: [{ type: 'text', text: prompt }] }, limits.promptMs);
    const stop = field(turn, 'stopReason');
    if (typeof stop !== 'string') throw error('RESPONSE', 'ended the turn without a stop reason.');
    return { text: chunks.join(''), stopReason: methodName(stop), refused };
  } finally {
    signal?.removeEventListener('abort', abort);
    await lines.close();
  }
}
