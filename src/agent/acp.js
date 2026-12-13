import { commandName } from '../branding.ts';
import { DiscoveryError } from '../errors.ts';
import { startLines } from '../plugins/lines.js';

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

const isMap = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const methodName = (method) => (/^[a-z_]+(?:\/[a-z_]+)*$/.test(method) && method.length <= 64 ? method : 'other');

/**
 * Sends one text prompt to an ACP agent and returns the text it answered with.
 *
 * sbx is the client. It starts the agent with the same process rules as a plug-in and speaks
 * JSON-RPC 2.0 lines on its stdio: `initialize`, `session/new`, `session/prompt`. It declares no
 * file system and no terminal capability. Whatever the agent asks of the client is refused: a
 * permission request is rejected, and any other request, such as `fs/read_text_file` or
 * `terminal/create`, gets a JSON-RPC error. Only `agent_message_chunk` text is kept.
 *
 * @param {{command: string[], prompt: string, limits?: object, signal?: AbortSignal}} options
 * @returns {Promise<{text: string, stopReason: string, refused: {method: string, count: number}[]}>}
 *   Fails with an `AGENT_` code. `refused` rides on the error too.
 */
export async function promptAgent({ command: [executable, ...args], prompt, limits: overrides, signal }) {
  const limits = { ...agentLimits, ...overrides };
  signal?.throwIfAborted();
  const refused = [];
  const error = (code, message, details) =>
    Object.assign(new DiscoveryError('AGENT_' + code, `The agent ${message}`), { refused, ...details });
  const pending = new Map();
  const chunks = [];
  let replyBytes = 0;
  let asked = 0;
  let nextId = 1;
  let sessionId;

  // The agent is the one asking here. Nothing it asks for is given.
  function refuse(id, method, params) {
    if (typeof id !== 'string' && !Number.isInteger(id)) {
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
    const reject = (Array.isArray(params?.options) ? params.options : []).find((option) =>
      typeof option?.optionId === 'string' && ['reject_once', 'reject_always'].includes(option.kind));
    // With no way to say no, the request is cancelled.
    const outcome = reject ? { outcome: 'selected', optionId: reject.optionId } : { outcome: 'cancelled' };
    return lines.send({ id, result: { outcome } });
  }

  function notified(method, params) {
    const { sessionUpdate, content } = isMap(params?.update) ? params.update : {};
    if (method !== 'session/update' || params?.sessionId !== sessionId || sessionUpdate !== 'agent_message_chunk' ||
        content?.type !== 'text' || typeof content.text !== 'string') return;
    replyBytes += Buffer.byteLength(content.text);
    if (replyBytes > limits.replyBytes) {
      return lines.end(error('LIMIT', `answered with more than ${limits.replyBytes} bytes of text.`));
    }
    chunks.push(content.text);
  }

  function receive(message) {
    if (!isMap(message) || message.jsonrpc !== '2.0') {
      return lines.end(error('PROTOCOL', 'sent a message that is not JSON-RPC 2.0.'));
    }
    const { id, method, params } = message;
    if (typeof method === 'string') return id === undefined ? notified(method, params) : refuse(id, method, params);
    const call = pending.get(id);
    if (!call || Object.hasOwn(message, 'result') === Object.hasOwn(message, 'error')) {
      return lines.end(error('PROTOCOL', 'sent a response the client did not ask for.'));
    }
    pending.delete(id);
    clearTimeout(call.timer);
    if (!message.error) return call.resolve(message.result);
    // The agent's own error text is not repeated: it could carry anything.
    const rpcCode = Number.isInteger(message.error?.code) ? message.error.code : undefined;
    call.reject(error('ERROR', `refused ${call.method}.`, { rpcCode }));
  }
  function ended(reason) {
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

  function request(method, params, timeoutMs) {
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
    if (!isMap(hello) || !Number.isInteger(hello.protocolVersion)) {
      throw error('RESPONSE', 'sent an initialize reply with no protocol version.');
    }
    if (hello.protocolVersion !== acpVersion) {
      throw error('VERSION', `speaks ACP version ${hello.protocolVersion}. This ${commandName} speaks version ${acpVersion}.`);
    }
    // The session's directory is the agent's own empty one. No MCP server is offered.
    const opened = await request('session/new', { cwd: lines.home, mcpServers: [] }, limits.startMs);
    if (!isMap(opened) || typeof opened.sessionId !== 'string' || !opened.sessionId) {
      throw error('RESPONSE', 'sent a session/new reply with no session ID.');
    }
    sessionId = opened.sessionId;
    const turn = await request('session/prompt', { sessionId, prompt: [{ type: 'text', text: prompt }] }, limits.promptMs);
    if (!isMap(turn) || typeof turn.stopReason !== 'string') throw error('RESPONSE', 'ended the turn without a stop reason.');
    return { text: chunks.join(''), stopReason: methodName(turn.stopReason), refused };
  } finally {
    signal?.removeEventListener('abort', abort);
    await lines.close();
  }
}
