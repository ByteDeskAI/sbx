import { createInterface } from 'node:readline';

const [, , mode, text] = process.argv;
function send(frame: object): void {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
}
for await (const line of createInterface({ input: process.stdin })) {
  const request: unknown = JSON.parse(line);
  if (!request || typeof request !== 'object' || !('id' in request) || typeof request.id !== 'number' ||
      !('method' in request) || typeof request.method !== 'string') continue;
  const { id, method } = request;
  if (method === 'initialize') send({ id, result: { protocolVersion: 1 } });
  if (method === 'session/new') send({ id, result: { sessionId: mode === 'missing' ? '' : 'id' } });
  if (method === 'session/prompt') {
    if (mode === 'requests') {
      send({ id: 'one', method: 'session/request_permission', params: {} });
      send({ id: 'two', method: 'a'.repeat(65), params: {} });
      send({ id: 'three', method: 'unsupported method', params: {} });
    }
    send({ method: 'session/update', params: { sessionId: 'id',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
    send({ id, result: mode === 'unfinished' ? {} : { stopReason: 'end_turn' } });
  }
}
