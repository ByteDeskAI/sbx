import manifest from '../package.json' with { type: 'json' };
import { checkImports } from './imports.mts';
import { execFileSync } from 'node:child_process';
import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const compiler = join(root, 'tools/node_modules/typescript/bin/tsc');

export interface StageOptions {
  readonly parent: string;
}

// Callers supply an owned scratch directory. Never reuse stale emitted modules.
export async function stagePackage({ parent }: StageOptions): Promise<string> {
  await mkdir(parent, { recursive: true });
  const stage = await mkdtemp(join(parent, 'sbx-package-'));
  try {
    execFileSync(process.execPath, [compiler, '--project', 'tsconfig.json', '--outDir', stage],
      { cwd: root, stdio: 'inherit' });
    for (const name of ['schema', 'src/recipes/builtin', 'README.md',
      'capabilities.json', 'LICENSE', 'NOTICE.md', 'node_modules']) {
      await cp(join(root, name), join(stage, name), { recursive: true, verbatimSymlinks: true });
    }
    const installed = { ...manifest, bin: { ...manifest.bin, sbx: './bin/sbx.js' } };
    await writeFile(join(stage, 'package.json'), JSON.stringify(installed, null, 2) + '\n');
    await chmod(join(stage, 'bin/sbx.js'), 0o755);
    return stage;
  } catch (error) {
    await rm(stage, { recursive: true, force: true });
    throw error;
  }
}

async function checkLegacy(): Promise<void> {
  const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '--',
    'src', 'bin', 'scripts', 'tools', 'test', 'plugins', 'examples'], { cwd: root, encoding: 'utf8' });
  await checkImports(files.split('\n'));
  const fixtures = (await readFile(join(root, 'tools/fixture-js.txt'), 'utf8')).trim().split('\n').filter(Boolean);
  const scripts = files.split('\n').filter((name) => /\.[cm]?js$/.test(name));
  for (const name of fixtures) {
    if (!scripts.includes(name) || !name.startsWith('examples/') || !name.endsWith('/next.config.mjs') ||
        await readFile(join(root, name), 'utf8') !== 'export default {};\n') {
      throw new Error('Expected an empty Next.js discovery fixture: ' + name);
    }
  }
  const current = scripts.filter((name) => !fixtures.includes(name)).sort();
  const baseline = await readFile(join(root, 'tools/legacy-js.txt'), 'utf8');
  if (current.join('\n') + '\n' !== baseline) {
    throw new Error('Write new modules in TypeScript. Remove migrated paths from tools/legacy-js.txt.');
  }
}

if (import.meta.main) {
  await checkLegacy();
  execFileSync(process.execPath, [compiler, '--project', 'tools/tsconfig.json'], { cwd: root, stdio: 'inherit' });
  const output = await stagePackage({ parent: join(root, 'dist') });
  console.log(output);
}
