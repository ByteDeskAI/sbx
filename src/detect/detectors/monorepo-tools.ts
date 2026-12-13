import type { Detector, Contribution } from '../port.ts';
import type { Content } from '../text.ts';
import { decodeYaml } from '../../compose/yaml.ts';
import { fact } from '../facts.ts';
import { matcher } from '../ignore.ts';
import { basename, dirname, eachFile, invalidFile, isObject, keyLine, lines, parseJson, parseToml, workloadId, yamlList, yamlMap,
  yamlScalar } from '../text.ts';

const globs = (value: unknown): string[] => Array.isArray(value)
  ? value.filter((item: unknown): item is string => typeof item === 'string' && !!item.trim()) : [];
const tidy = (pattern: string) => `/${pattern.trim().replace(/^!/, '').replace(/^\.\//, '').replace(/\/+$/, '')}`;

// The package manifests of another detector say the same thing about a broken file, so a file that
// both read is reported once, there.
const quiet = <T>(read: () => T) => { try { return read(); } catch { return undefined; } };

function reader({ present, app }: {present: string[]; app: string | undefined}): Record<string, (file: Content) => Contribution[]> {
  // The member folders are the ones that match a workspace pattern and hold the tool's own manifest.
  // The patterns are matched against paths the scan already listed. No folder is read.
  function members(patterns: string[], manifest: string, file: Content, line: number) {
    const include = matcher(patterns.filter((pattern) => !pattern.startsWith('!')).map(tidy));
    const exclude = matcher(patterns.filter((pattern) => pattern.startsWith('!')).map(tidy));
    return present.filter((path) => basename(path) === manifest).map(dirname)
      .filter((folder) => folder !== '.' && include(folder) && !exclude(folder) && workloadId(folder, app))
      .map((folder) => fact('workload', { workload: workloadId(folder, app), path: folder }, file, line));
  }
  const json = (file: Content) => {
    const data = parseJson(file, { comments: true });
    if (!isObject(data)) throw invalidFile(file, 1, 'Expected a JSON object.');
    return data;
  };
  const nx = present.includes('nx.json');

  return {
    'pnpm-workspace.yaml'(file) {
      const packages = yamlMap(decodeYaml(file.text, file.path, { redactErrors: true })).get('packages');
      return members(globs(yamlList(packages).map(yamlScalar)), 'package.json', file, packages?.keyLocation?.line ?? 1);
    },
    'package.json'(file) {
      const data = quiet(() => parseJson(file));
      const workspaces = isObject(data) ? data['workspaces'] : undefined;
      const listed = isObject(workspaces) ? workspaces['packages'] : workspaces;
      return members(globs(listed), 'package.json', file, keyLine(file.text, 'workspaces'));
    },
    'lerna.json'(file) {
      return [fact('framework', { framework: 'lerna' }, file),
        ...members(globs(json(file)['packages']), 'package.json', file, keyLine(file.text, 'packages'))];
    },
    'turbo.json': (file) => (json(file), [fact('framework', { framework: 'turborepo' }, file)]),
    'nx.json': (file) => (json(file), [fact('framework', { framework: 'nx' }, file)]),
    // Nx marks each project as an application or a library. Only an application is an app.
    'project.json'(file) {
      const folder = dirname(file.path);
      if (!nx || json(file)['projectType'] !== 'application' || folder === '.' || !workloadId(folder, app)) return [];
      return [fact('workload', { workload: workloadId(folder, app), path: folder }, file, keyLine(file.text, 'projectType'))];
    },
    'go.work'(file) {
      const facts: Contribution[] = [];
      let block = false;
      for (const { text, line } of lines(file.text).map((row) => ({ ...row, text: (row.text.split('//')[0] ?? '').trim() }))) {
        const [, single] = /^use\s+([^()\s]+)$/.exec(text) ?? [];
        if (/^use\s*\($/.test(text)) block = true;
        else if (text === ')') block = false;
        else if (single || (block && text)) facts.push(...members([single ?? text], 'go.mod', file, line));
      }
      return facts;
    },
    'Cargo.toml'(file) {
      const rows = quiet(() => parseToml(file)) ?? [];
      const list = (key: string) => rows.find((row) => row.table === 'workspace' && row.key === key);
      const patternsOf = (key: string) => {
        const items = list(key)?.value;
        return Array.isArray(items) ? globs(items.map(item => item.value)) : [];
      };
      const patterns = [...patternsOf('members'), ...patternsOf('exclude').map(pattern => '!' + pattern)];
      return members(patterns, 'Cargo.toml', file, list('members')?.line ?? 1);
    },
  };
}

// A workspace file names the folders that are separate packages. Each one that exists is reported
// as a workload with its folder, so it shows up in the `app` decision and can be chosen with --app.
export const monorepoDetector: Detector = {
  type: 'monorepo-tools',
  tiers: ['configured'],
  files: ['/pnpm-workspace.yaml', '/package.json', '/lerna.json', '/turbo.json', '/nx.json', 'project.json', '/go.work', '/Cargo.toml'],
  present: ['package.json', 'go.mod', 'Cargo.toml'],
  detect({ files, present, app, warn }) {
    const readers = reader({ present: [...present, ...files.map(({ path }) => path)], app });
    return eachFile(files, warn, (file) => readers[basename(file.path)]?.(file) ?? []);
  },
};
