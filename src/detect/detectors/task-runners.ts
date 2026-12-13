import type { Detector, Contribution } from '../port.ts';
import type { Content } from '../text.ts';
import { decodeYaml } from '../../compose/yaml.ts';
import { fact } from '../facts.ts';
import { basename, dirname, eachFile, invalidFile, isObject, jobId, keyLine, parseJson, workloadId, yamlMap } from '../text.ts';

// What a task name usually means, most likely name first. Other names are left out.
import type { DataObject } from '../../compose/yaml.ts';
interface Task { name: string; line: number }
interface Runner {
  files: string[];
  skip?: string[];
  run(name: string, data?: DataObject): string;
  tasks(file: Content): Task[] & {data?: DataObject};
}
const roles = [
  ['start-command', ['dev', 'start', 'serve', 'run', 'up', 'develop', 'watch']],
  ['test-command', ['test', 'tests', 'check', 'unit']],
  ['build-command', ['build', 'compile']],
  ['migration-job', ['migrate', 'db:migrate', 'db-migrate', 'db_migrate', 'migrations']],
  ['seed-job', ['seed', 'db:seed', 'db-seed', 'db_seed']],
] as const;
const setups = ['setup', 'bootstrap', 'install', 'init', 'deps'];

// Task names at the start of a line. The lines under a task are never read.
const named = (pattern: RegExp) => (file: Content) => file.text.split('\n')
  .flatMap((row, index) => (pattern.test(row) ? [{ name: pattern.exec(row)?.[1] ?? '', line: index + 1 }] : []));

function json(file: Content) {
  const data = parseJson(file);
  if (!isObject(data)) throw invalidFile(file, 1, 'Expected a JSON object.');
  return data;
}
const scripts = (file: Content, data: DataObject) => Object.keys(isObject(data['scripts']) ? data['scripts'] : {})
  .map((name) => ({ name, line: keyLine(file.text, name, 'scripts') }));

// Each runner: how to list its task names and how a task is run. `skip` names tasks that another
// detector reports or that the tool runs by itself.
const runners: Runner[] = [
  { files: ['Makefile', 'makefile', 'GNUmakefile'], run: (name) => `make ${name}`, tasks: named(/^([A-Za-z0-9][\w.-]*)\s*:(?![:=])/) },
  { files: ['justfile', 'Justfile', '.justfile'], run: (name) => `just ${name}`, tasks: named(/^@?([A-Za-z_][\w-]*)(?:\s[^:=]*)?:(?!=)/) },
  { files: ['Taskfile.yml', 'Taskfile.yaml'], run: (name) => `task ${name}`,
    tasks(file) {
      const tasks = yamlMap(decodeYaml(file.text, file.path, { redactErrors: true })).get('tasks');
      if (tasks?.kind !== 'mapping') throw invalidFile(file, tasks?.keyLocation?.line ?? 1, 'Expected a "tasks" mapping.');
      return [...tasks.entries].map(([name, entry]) => ({ name, line: entry.keyLocation?.line ?? 1 }));
    } },
  // The manifest detector maps dev, start, test and build. Install hooks run by themselves.
  { files: ['package.json'], skip: ['dev', 'start', 'test', 'build', 'install'],
    run: (name, data) => `${/^([a-z]+)@\d/.exec(String(data?.['packageManager']))?.[1] ?? 'npm'} run ${name}`,
    // The manifest detector reports a broken package.json.
    tasks(file) { try { const data = json(file); return Object.assign(scripts(file, data), { data }); } catch { return []; } } },
  { files: ['composer.json'], skip: ['install'], run: (name) => `composer run-script ${name}`,
    tasks: (file) => scripts(file, json(file)) },
  { files: ['Rakefile'], run: (name) => `rake ${name}`, tasks: named(/^task\s+(?::|["'])?([A-Za-z_]\w*(?::[A-Za-z_]\w*)*)/) },
  { files: ['noxfile.py'], run: (name) => `nox -s ${name}`, tasks: (file) => named(/^def\s+([A-Za-z_]\w*)\s*\(/)(file)
    .filter(({ line }) => /^@(?:nox\.)?session\b/.test(file.text.split('\n')[line - 2] ?? '')) },
  // tox has environments, not named tasks. Any environment means `tox` runs the tests.
  { files: ['tox.ini'], run: () => 'tox',
    tasks: (file) => named(/^\[(tox|testenv)[\]:]/)(file).slice(0, 1).map(({ line }) => ({ name: 'test', line })) },
];
const runnerOf = (path: string) => runners.find(({ files }) => files.includes(basename(path)));

function read(file: Content, app: string | undefined) {
  const workload = workloadId(dirname(file.path), app);
  if (!workload) return [];
  const runner = runnerOf(file.path);
  if (!runner) return [];
  const { run, tasks, skip = [] } = runner;
  const listed = tasks(file);
  const found = listed.filter(({ name }) => !skip.includes(name));
  const command = (task: Task) => run(task.name, listed.data);
  const facts: Contribution[] = [];
  for (const [kind, names] of roles) {
    const task = names.map((name) => found.find((candidate) => candidate.name === name)).find(Boolean);
    if (!task) continue;
    const job = kind.endsWith('-job') ? jobId(workload, kind === 'seed-job' ? 'seed' : 'migrate') : undefined;
    facts.push(fact(kind, job ? { job, command: command(task) } : { workload, command: command(task) }, file, task.line, task.name));
  }
  for (const task of found.filter(({ name }) => setups.includes(name))) {
    facts.push(fact('setup-command', { workload, name: task.name, command: command(task) }, file, task.line, task.name));
  }
  return facts;
}

// A task runner names commands a person runs by hand. A name such as `dev` or `migrate` is a hint
// at what it does, so every fact here is `suggested`. Only the name is used. Nothing is run.
export const taskRunnersDetector: Detector = {
  type: 'task-runners',
  tiers: ['suggested'],
  scope: 'app',
  files: runners.flatMap(({ files }) => files),
  detect: ({ files, app, warn }) => eachFile(files, warn, (file) => read(file, app)),
};
