import type { Files, Frontend } from './contracts.ts';
import { realpath } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { isWithin } from '../files.ts';
import { runTool } from './host.ts';
import { refuse, walkSources } from './scan.ts';

const imported = /\b(?:import\*?|amends|extends)\s*\(?\s*"([^"\\\n]*)"/g;

// Pkl loads its standard library whatever `--allowed-modules` says. Two of its modules report the
// machine and the evaluator, so the scan refuses them in the file and in the modules it imports by
// a plain relative path. Everything else is confined by the flags below.
async function check({ root, file, maxBytes }: Files) {
  await walkSources({ root, file, maxBytes }, async (text, path) => {
    const banned = /\bpkl:(?:platform|release)\b/.exec(text);
    if (banned) refuse('The pkl:platform and pkl:release modules are not allowed.', root, path, text, banned.index);
    const next = [];
    for (const match of text.matchAll(imported)) {
      if (!match[1]?.endsWith('.pkl') || /^[\w+.-]+:|^\/|^@|\*/.test(match[1])) continue; // not a relative file: the flags decide
      // The pattern can match text in a comment, so a path that is absent or linked is left to the flags.
      const target = resolve(dirname(path), match[1]);
      const real = await realpath(target).catch(() => null);
      if (real === target && isWithin(root, real)) next.push(real);
    }
    return next;
  });
}

// Tested with pkl 0.33.1. No `--property`, `--env-var`, `--module-path`, `--external-*-reader`,
// `--project-dir` or HTTP option is passed.
export const pkl: Frontend = {
  type: 'pkl',
  extensions: ['.pkl'],
  version: ['--version'],
  async render({ root, file, tool, scratch, maxBytes, timeoutMs = 20_000, ...host }) {
    await check({ root, file, maxBytes });
    return runTool({
      ...host, type: 'pkl', tool, maxBytes, timeoutMs, cwd: scratch, env: { HOME: scratch },
      args: [
        'eval', '--format', 'json', '--color', 'never',
        // Modules and resources are files under the tree, checked after links are resolved. The one
        // property is how `--format` reaches the renderer. Nothing matches `env:`, `prop:`, `https:` or `package:`.
        '--root-dir', root, '--allowed-modules', 'file:', '--allowed-resources', 'file:,prop:pkl\\.outputFormat$',
        '--no-cache', '--no-project', '--settings', 'pkl:settings',
        // The evaluator's own limit outlasts ours, so ours names the failure.
        '--timeout', String(Math.ceil(timeoutMs / 1000) + 5), '--working-dir', scratch, file,
      ],
    });
  },
};
