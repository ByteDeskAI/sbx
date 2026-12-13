import { failures, text } from './options.js';

async function readStdinBounded(maxBytes = 256 * 1024) {
  if (process.stdin.isTTY) return '';
  const chunks = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) break;
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export const spiCommands = [{
  type: 'spi',
  usage: [
    'spi status [--tree <directory>]',
    'spi context-provider [--run-store <directory>]',
  ],
  options: { tree: text, 'run-store': text },
  positionals: { min: 1, max: 1 },
  actions: ['status', 'context-provider'],
  validate: (values, [action]) => (action === 'status' ? values['run-store'] === undefined : values.tree === undefined),
  async execute({ values, positionals: [action], machine, out }) {
    const { handleContextProviderRequest, spiStatusReport } = await import('../spi/contracts.js');
    if (action === 'status') {
      return spiStatusReport({ tree: values.tree, machine });
    }
    const raw = await readStdinBounded().catch(() => '');
    const line = raw.split('\n').map((s) => s.trim()).find(Boolean) ?? '';
    const reply = await handleContextProviderRequest(line, { store: values['run-store'] });
    out(JSON.stringify(reply));
    return undefined;
  },
  failure: failures.plan,
}];
