import type { Files, Frontend } from './contracts.ts';
import { lstat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { readText } from '../files.ts';
import { runTool } from './host.ts';
import { insideTree, refuse, sourcesIn, walkSources } from './scan.ts';

const skipped = /(?:[\s,;]+|\/\/[^\n]*)*/y;
const attribute = /@[\w.]+\([^()"'#\\\n]*\)/y;
const packageClause = /package[ \t]+[\w$#]+/y;
const importWord = /import(?![\w$#])/y;
const importSpec = /(?:[\w$#.]+[ \t]+)?"([^"\\\n]*)"/y;

// CUE allows imports only between the package clause and the first declaration, so reading that
// preamble finds every import. An import written in a form not read here is refused.
function importsOf(text: string, unreadable: (at: number) => never) {
  const found: {path: string; index: number}[] = [];
  let index = 0;
  const take = (pattern: RegExp) => {
    pattern.lastIndex = index;
    const match = pattern.exec(text);
    if (match) index = pattern.lastIndex;
    return match;
  };
  const spec = () => {
    const at = index;
    const match = take(importSpec) ?? unreadable(at);
    found.push({ path: match[1] ?? unreadable(at), index: at });
  };
  for (;;) {
    take(skipped);
    if (take(attribute) || take(packageClause)) continue;
    if (!take(importWord)) {
      // Anything else here starts the declarations. A preamble form not read above could hide an import.
      if (/^(?:@|package(?![\w$#]))/.test(text.slice(index, index + 8))) unreadable(index);
      return found;
    }
    take(skipped);
    if (text[index] !== '(') {
      spec();
      continue;
    }
    index += 1;
    for (take(skipped); text[index] !== ')'; take(skipped)) spec();
    index += 1;
  }
}

// The module path of the tree's own module. Only its packages and the standard library can be imported.
async function modulePath(root: string, maxBytes: number) {
  const file = join(root, 'cue.mod', 'module.cue');
  try {
    for (const path of [dirname(file), file]) {
      if ((await lstat(path)).isSymbolicLink()) refuse('The CUE module files must not be links.', root, file);
    }
  } catch (error) {
    if (error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return null;
    throw error;
  }
  // Vendored package directories can shadow a module package, and can be links.
  for (const legacy of ['pkg', 'usr', 'gen']) {
    const found = await lstat(join(dirname(file), legacy)).catch((error: unknown) => {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error;
    });
    if (found) refuse(`The cue.mod/${legacy} directory is not supported.`, root, file);
  }
  const text = await readText(file, maxBytes, { file: 'cue.mod/module.cue', line: 1, column: 1 });
  const match = /^[ \t]*module:[ \t]*"([^"\\\n@]+)(?:@v\d+)?"/m.exec(text);
  return match?.[1] ? match[1] : refuse('The CUE module path could not be read.', root, file);
}

async function check({ root, file, maxBytes }: Files) {
  const module = await modulePath(root, maxBytes);
  await walkSources({ root, file, maxBytes }, async (text, path) => {
    const banned = /@(?:embed|extern|tag)\s*\(/.exec(text);
    if (banned) refuse('CUE @embed, @extern and @tag attributes are not allowed.', root, path, text, banned.index);
    const next = [];
    const unreadable = (index: number) => refuse('A CUE import could not be read.', root, path, text, index);
    for (const { path: spec, index } of importsOf(text, unreadable)) {
      const name = spec.replace(/:[^/]*$/, '').replace(/@v\d+$/, '');
      if (!name.split('/')[0]?.includes('.')) continue; // standard library
      if (module === null || (name !== module && !name.startsWith(module + '/'))) {
        refuse('A CUE import must name the standard library or a package of the module at the tree root.',
          root, path, text, index);
      }
      // CUE merges a package with the files of the same package in every parent directory.
      const target = await insideTree(root, join(root, name.slice(module.length)), 'directory', path, text, index);
      for (let directory = target; ; directory = dirname(directory)) {
        next.push(...await sourcesIn(root, directory, '.cue', path, text, index));
        if (directory === root) break;
      }
    }
    return next;
  });
  return module !== null;
}

// Tested with cue v0.18.0. No `--inject`, `--inject-vars`, `--path` or other input is passed.
export const cue: Frontend = {
  type: 'cue',
  extensions: ['.cue'],
  version: ['version'],
  async render({ root, file, tool, scratch, maxBytes, ...host }) {
    const inModule = await check({ root, file, maxBytes });
    // Imports resolve from the module above the working directory. With no module in the tree the
    // evaluator runs in an empty directory, where it refuses every import but the standard library.
    return runTool({
      ...host, type: 'cue', tool, maxBytes, args: ['export', '--out', 'json', file], cwd: inModule ? root : scratch,
      env: { HOME: scratch, CUE_REGISTRY: 'none' },
    });
  },
};
