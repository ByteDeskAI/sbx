import { handleContextProviderRequest, type ContextReply, type ContextServices } from './context.ts';

export async function readContextRequest(input: AsyncIterable<unknown>, services: ContextServices): Promise<ContextReply> {
  const bytes: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of input) {
      if (typeof chunk !== 'string' && !Buffer.isBuffer(chunk)) return handleContextProviderRequest('', services);
      const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      total += buffer.length;
      if (total > 256 * 1024) return handleContextProviderRequest('', services);
      bytes.push(buffer);
    }
    const raw = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(bytes)).trim();
    return handleContextProviderRequest(raw.includes('\n') ? '' : raw, services);
  } catch {
    return handleContextProviderRequest('', services);
  }
}
