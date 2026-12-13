import type { Files, Frontend } from './contracts.ts';
import { dirname, isAbsolute, resolve } from 'node:path';
import { runTool } from './host.ts';
import { insideTree, refuse, walkSources } from './scan.ts';

const blank = /\s+|\/\/[^\n]*|#[^\n]*/y;
const quoted = /"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'/y;
const verbatim = /@"(?:[^"]|"")*"|@'(?:[^']|'')*'/y;
const word = /[A-Za-z_][A-Za-z0-9_]*/y;
const blockStart = /\|\|\|-?[ \t\r]*\n(?:\r?\n)*([ \t]+)/y;
const kinds = ['import', 'importstr', 'importbin'];

// Jsonnet takes an import path only as a string literal, so its tokens name every file it can
// read. Strings and comments are skipped as tokens, so text inside them is never taken for an import.
function importsOf(text: string, unreadable: (at: number) => never) {
  const found = [];
  let index = 0;
  let pending = null;
  const take = (pattern: RegExp) => {
    pattern.lastIndex = index;
    const match = pattern.exec(text);
    if (match) index = pattern.lastIndex;
    return match?.[0];
  };
  while (index < text.length) {
    const at = index;
    if (take(blank)) continue;
    if (text.startsWith('/*', index)) {
      const end = text.indexOf('*/', index + 2);
      if (end < 0) unreadable(at);
      index = end + 2;
      continue;
    }
    const plain = take(quoted);
    const literal = plain ?? take(verbatim);
    if (literal) {
      if (pending) {
        if (plain?.includes('\\')) unreadable(at);
        const quote = literal.at(-1) ?? unreadable(at);
        found.push({ ...pending, path: plain ? plain.slice(1, -1) : literal.slice(2, -1).replaceAll(quote + quote, quote) });
        pending = null;
      }
      continue;
    }
    if (pending || text[index] === '"' || text[index] === "'") unreadable(at);
    blockStart.lastIndex = index;
    const block = blockStart.exec(text);
    if (block?.[1]) {
      // A text block runs while its lines keep the first line's indent, and ends at `|||`.
      index = blockStart.lastIndex - block[1].length;
      for (;;) {
        const end = text.indexOf('\n', index);
        const line = text.slice(index, end < 0 ? text.length : end);
        if (line.startsWith(block[1]) || line === '' || line === '\r') {
          if (end < 0) unreadable(at);
          index = end + 1;
          continue;
        }
        const close = /^[ \t]*\|\|\|/.exec(line) ?? unreadable(at);
        index += close[0].length;
        break;
      }
      continue;
    }
    const name = take(word);
    if (name && kinds.includes(name)) pending = { kind: name, index: at };
    else if (!name) index += 1;
  }
  if (pending) unreadable(pending.index);
  return found;
}

async function check({ root, file, maxBytes }: Files) {
  await walkSources({ root, file, maxBytes }, async (text, path) => {
    const next = [];
    const unreadable = (index: number) => refuse('A Jsonnet import could not be read.', root, path, text, index);
    for (const { kind, path: spec, index } of importsOf(text, unreadable)) {
      if (kind === 'importbin') refuse('Jsonnet importbin is not allowed.', root, path, text, index);
      if (isAbsolute(spec) || spec.includes('\0')) {
        refuse('A Jsonnet import must be a path relative to the importing file.', root, path, text, index);
      }
      const target = await insideTree(root, resolve(dirname(path), spec), 'file', path, text, index);
      if (kind === 'import') next.push(target);
    }
    return next;
  });
}

// Tested with go-jsonnet v0.22.0. The same arguments work with the C++ jsonnet. No `--ext-*`,
// `--tla-*` or `--jpath` is passed, and `JSONNET_PATH` is absent, so an import resolves only
// against the importing file's directory. Jsonnet has no flag that confines imports: the scan does.
export const jsonnet: Frontend = {
  type: 'jsonnet',
  extensions: ['.jsonnet'],
  version: ['--version'],
  async render({ root, file, tool, scratch, maxBytes, ...host }) {
    await check({ root, file, maxBytes });
    return runTool({ ...host, type: 'jsonnet', tool, maxBytes, args: ['--', file], cwd: scratch, env: {} });
  },
};
