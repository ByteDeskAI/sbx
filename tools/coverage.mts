import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mergeScriptCovs, type ScriptCov } from '@bcoe/v8-coverage';
import { parse } from 'acorn';
import { convert } from 'ast-v8-to-istanbul';
import istanbul, { type CoverageSummaryData, type FileCoverage } from 'istanbul-lib-coverage';
import { Ajv } from 'ajv';

const root = fileURLToPath(new URL('../', import.meta.url));
const metrics = ['lines', 'statements', 'functions', 'branches'] as const;
const count = { type: 'integer', minimum: 0 };
const scripts = new Ajv().compile<ScriptCov[]>({
  type: 'array', items: { type: 'object', required: ['url', 'scriptId', 'functions'], properties: {
    url: { type: 'string' }, scriptId: { type: 'string' },
    functions: { type: 'array', items: { type: 'object', required: ['functionName', 'ranges', 'isBlockCoverage'], properties: {
      functionName: { type: 'string' }, isBlockCoverage: { type: 'boolean' },
      ranges: { type: 'array', minItems: 1, items: { type: 'object', required: ['startOffset', 'endOffset', 'count'],
        properties: { startOffset: count, endOffset: count, count } } },
    } } },
  } },
});

export function exceedsThreshold({ covered, total }: Pick<CoverageSummaryData['lines'], 'covered' | 'total'>): boolean {
  return total > 0 && covered * 100 > total * 95;
}

async function inventory(): Promise<string[]> {
  const paths: string[] = [];
  for (const base of ['src', 'bin', 'scripts', 'plugins', 'examples']) {
    for (const entry of await readdir(join(root, base), { recursive: true, withFileTypes: true })) {
      const file = join(entry.parentPath, entry.name);
      if (entry.isFile() && /\.[cm]?[jt]s$/.test(file) && !file.includes('/node_modules/')) paths.push(file);
    }
  }
  return paths.sort();
}

export async function collect(directory: string): Promise<Map<string, ScriptCov[]>> {
  const results = new Map<string, ScriptCov[]>();
  for (const file of await readdir(directory)) {
    const data: unknown = JSON.parse(await readFile(join(directory, file), 'utf8'));
    if (!scripts(data)) throw new Error('Invalid V8 coverage data');
    for (const script of data) {
      const rows = results.get(script.url) ?? [];
      rows.push(script);
      results.set(script.url, rows);
    }
  }
  return results;
}

export async function measureSource(path: string, observations: ScriptCov[]): Promise<FileCoverage> {
  const url = pathToFileURL(path).href;
  const source = await readFile(path, 'utf8');
  const code = path.endsWith('ts') ? stripTypeScriptTypes(source) : source;
  const coverage = mergeScriptCovs(observations) ?? { url, functions: [] };
  const ast = parse(code, { ecmaVersion: 'latest', sourceType: 'module', locations: true, ranges: true });
  const data = await convert({ ast, code, coverage, wrapperLength: 0 });
  const entry = Object.values(data)[0];
  if (!entry) throw new Error('Missing coverage for ' + path);
  const item = istanbul.createFileCoverage(entry);
  if (!coverage.functions.length) item.resetHits();
  return item;
}

export async function report(directory: string): Promise<boolean> {
  const results = await collect(directory);
  const map = istanbul.createCoverageMap({});
  const files: Record<string, CoverageSummaryData> = {};
  for (const path of await inventory()) {
    const item = await measureSource(path, results.get(pathToFileURL(path).href) ?? []);
    map.addFileCoverage(item);
    files[relative(root, path)] = item.toSummary().toJSON();
  }
  const total = map.getCoverageSummary().toJSON();
  const destination = join(root, 'dist/coverage');
  await mkdir(destination, { recursive: true });
  await writeFile(join(destination, 'summary.json'), JSON.stringify({ total, files }, null, 2));
  await writeFile(join(destination, 'coverage-final.json'), JSON.stringify(map.toJSON()));
  for (const metric of metrics) {
    const { covered, total: size } = total[metric];
    const result = exceedsThreshold(total[metric]) ? 'PASS' : 'FAIL';
    console.log(metric, covered + '/' + size, size ? (100 * covered / size).toFixed(2) + '%' : 'unmeasured', result);
  }
  return metrics.every(metric => exceedsThreshold(total[metric]));
}

async function run(): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'sbx-coverage-'));
  try {
    const hook = new URL('./coverage-hook.mts', import.meta.url);
    hook.searchParams.set('output', pathToFileURL(directory).href);
    const options = [process.env['NODE_OPTIONS'], '--import=' + hook.href].filter(Boolean).join(' ');
    const test = spawnSync('npm', ['test'], { cwd: root, stdio: 'inherit', env: { ...process.env, NODE_OPTIONS: options } });
    if (test.error) throw test.error;
    const passed = await report(directory);
    if (test.status !== 0 || !passed) process.exitCode = 1;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
if (import.meta.main) await run();
