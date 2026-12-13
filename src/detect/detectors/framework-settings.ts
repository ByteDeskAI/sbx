import type { Detector, Contribution } from '../port.ts';
import type { Content } from '../text.ts';
import type { Draft } from '../facts.ts';
import type { YamlNode } from '../../compose/yaml.ts';
import { fact } from '../facts.ts';
import { databaseOfUrl } from '../hints.ts';
import { basename, dirname, eachFile, folderAbove, invalidFile, isObject, keyLine, lineAt, lines, parseJson, workloadId, yamlDocuments,
  yamlMap } from '../text.ts';

const configured = (item: Draft): Contribution => ({ ...item, tier: 'configured' });
const inferred = (item: Draft): Contribution => ({ ...item, tier: 'inferred' });
const validPort = (value: unknown) => (Number.isInteger(Number(value)) && Number(value) >= 1 && Number(value) <= 65535 ? Number(value) : undefined);

// What a framework does when nothing says otherwise. These are conventions, not statements in the
// file, so they are `inferred` and a person reviews them.
const conventions = {
  next: { port: 3000, command: 'npx next dev' },
  nuxt: { port: 3000, command: 'npx nuxt dev' },
  vite: { port: 5173, command: 'npx vite' },
  angular: { port: 4200, command: 'npx ng serve' },
  django: { port: 8000, command: 'python manage.py runserver' },
  rails: { port: 3000, command: 'bin/rails server', health: '/up' },
  spring: { port: 8080 },
  aspnet: { command: 'dotnet run' },
};

// The framework, then its defaults. A port the file states replaces the default port.
interface Convention { port?: number; command?: string; health?: string }
interface Settings {
  line?: number; quote?: string | undefined;
  ports?: {port: number | undefined; line: number}[]; health?: boolean;
}
function found(framework: keyof typeof conventions, workload: string, file: Content,
  { line = 1, quote, ports = [], health = true }: Settings = {}) {
  const { port, command, health: path }: Convention = conventions[framework];
  return [
    configured(fact('framework', { framework }, file, line, quote)),
    ...ports.map((entry) => configured(fact('port', { workload, port: entry.port }, file, entry.line))),
    ...(port && !ports.length ? [inferred(fact('port', { workload, port }, file, line))] : []),
    ...(command ? [inferred(fact('start-command', { workload, command }, file, line))] : []),
    ...(path && health ? [inferred(fact('health-path', { workload, path }, file, line))] : []),
  ];
}

function angular(file: Content, workload: string) {
  const data = parseJson(file, { comments: true });
  if (!isObject(data) || !isObject(data['projects'])) throw invalidFile(file, 1, 'Expected a "projects" object.');
  const ports = Object.values(data['projects']).map((project) => {
    const architect = isObject(project) ? project['architect'] : undefined;
    const serve = isObject(architect) ? architect['serve'] : undefined;
    const options = isObject(serve) ? serve['options'] : undefined;
    return isObject(options) ? validPort(options['port']) : undefined;
  }).filter(Boolean)
    .map((port) => ({ port, line: keyLine(file.text, 'port', 'serve') }));
  return found('angular', workload, file, { ports });
}

// The settings module is named in code. The file is matched as text and never run.
function django(file: Content, workload: string) {
  const match = /DJANGO_SETTINGS_MODULE["']\s*,\s*["']([\w.]+)["']/.exec(file.text);
  if (!match) return [];
  const line = lineAt(file.text, match.index);
  return [...found('django', workload, file, { line, quote: `DJANGO_SETTINGS_MODULE ${match[1]}` }),
    configured(fact('environment-key', { key: 'DJANGO_SETTINGS_MODULE', workload }, file, line))];
}

function rails(file: Content, workload: string) {
  const match = /<\s*Rails::Application\b/.exec(file.text);
  return match ? found('rails', workload, file, { line: lineAt(file.text, match.index) }) : [];
}

const springServices: [RegExp, string][] = [
  [/^spring\.(?:data\.)?redis\./, 'redis'], [/^spring\.data\.mongodb\./, 'mongo'], [/^spring\.kafka\./, 'kafka'],
  [/^spring\.rabbitmq\./, 'rabbitmq'], [/^spring\.(?:data\.)?elasticsearch\./, 'elasticsearch'],
];

// Flattens nested YAML to the dotted keys a properties file uses.
interface Property { key: string; value: string; line: number }
function flatten(node: YamlNode, prefix: string, rows: Property[]): Property[] {
  for (const [key, entry] of yamlMap(node)) {
    if (entry.kind === 'mapping') flatten(entry, `${prefix}${key}.`, rows);
    else rows.push({ key: prefix + key, value: entry.kind === 'scalar' ? String(entry.value ?? '') : '', line: entry.keyLocation?.line ?? 1 });
  }
  return rows;
}

const properties = (file: Content) => lines(file.text).filter(({ text }) => !/^[#!]/.test(text)).map(({ text, line }) => {
  const [, key = '', value = ''] = /^([^=:\s]+)\s*[=:\s]\s*(.*)$/.exec(text) ?? [undefined, text];
  return { key, value, line };
});

// Only the port, the kind of database and the names of settings are used. A connection URL can
// hold a password, so nothing past its scheme is read and it is never quoted.
function spring(file: Content, workload: string) {
  const rows = file.path.endsWith('.properties') ? properties(file) : yamlDocuments(file).flatMap((document) => flatten(document, '', []));
  const port = rows.map((row) => ({ port: validPort(/^(?:\$\{[\w.-]+:)?(\d+)\}?$/.exec(row.value)?.[1]), line: row.line, key: row.key }))
    .find((row) => row.key === 'server.port' && row.port);
  const facts = found('spring', workload, file, { ports: port ? [port] : [] });
  const seen = new Set();
  for (const { key, value, line } of rows) {
    const url = /^spring\.(?:datasource|r2dbc|flyway|liquibase)\.url$/.test(key) ? databaseOfUrl(value) : undefined;
    const service = url ?? springServices.find(([pattern]) => pattern.test(key))?.[1];
    if (!service || seen.has(service)) continue;
    seen.add(service);
    facts.push(configured(fact('service-need', { service }, file, line, url ? `${key} ${service}` : key)));
  }
  const actuator = rows.find(({ key }) => key.startsWith('management.'));
  if (actuator) facts.push(inferred(fact('health-path', { workload, path: '/actuator/health' }, file, actuator.line)));
  return facts;
}

const urlPorts = (text: string, pattern: RegExp, line: (match: RegExpExecArray) => number) => [...text.matchAll(pattern)]
  .map((match) => ({ port: validPort(match[1]), line: line(match) })).filter(({ port }) => port);

function programCs(file: Content, workload: string) {
  if (!/\bWebApplication\b|\bWebHost\b|ConfigureWebHostDefaults/.test(file.text)) return [];
  const stated = /(?:UseUrls|Urls\.Add|\.Run)\(\s*\$?"https?:\/\/[^":/\s]+:(\d{2,5})/g;
  const ports = urlPorts(file.text, stated, (match) => lineAt(file.text, match.index));
  return found('aspnet', workload, file, { ports });
}

function launchSettings(file: Content, workload: string) {
  const data = parseJson({ ...file, text: file.text.replace(/^﻿/, '') }, { comments: true });
  if (!isObject(data) || !isObject(data['profiles'])) throw invalidFile(file, 1, 'Expected a "profiles" object.');
  const profiles = Object.values(data['profiles']).filter(isObject);
  const line = keyLine(file.text, 'applicationUrl');
  const ports = profiles.flatMap((profile) => urlPorts(String(profile['applicationUrl'] ?? ''), /https?:\/\/[^:/;\s]+:(\d{2,5})/g, () => line));
  const variables = profiles.map((profile) => profile['environmentVariables']).filter(isObject);
  const keys = [...new Set(variables.flatMap(Object.keys))];
  const distinct = [...new Map(ports.map((entry) => [entry.port, entry])).values()];
  return [...found('aspnet', workload, file, { ports: distinct }),
    ...keys.map((key) => configured(fact('environment-key', { key, workload }, file, keyLine(file.text, key, 'environmentVariables'))))];
}

// Each entry: the file name pattern, the folder marker above which the app lives, and the reader.
// A script config such as next.config.js is never opened. Its name is all that is used.
const sources: [RegExp, string, (file: Content, workload: string) => Contribution[]][] = [
  [/^next\.config\.[cm]?[jt]s$/, '', (file, workload) => found('next', workload, file)],
  [/^nuxt\.config\.[cm]?[jt]s$/, '', (file, workload) => found('nuxt', workload, file)],
  [/^vite\.config\.[cm]?[jt]s$/, '', (file, workload) => found('vite', workload, file)],
  [/^angular\.json$/, '', angular],
  [/^manage\.py$/, '', django],
  [/^application\.rb$/, 'config/', rails],
  [/^application\.(?:properties|ya?ml)$/, 'src/main/resources/', spring],
  [/^Program\.cs$/, '', programCs],
  [/^launchSettings\.json$/, 'Properties/', launchSettings],
];

function read(file: Content, app: string | undefined) {
  const selected = sources.find(([name]) => name.test(basename(file.path)));
  if (!selected) return [];
  const [, marker, reader] = selected;
  const workload = workloadId(marker ? folderAbove(file.path, marker + basename(file.path)) : dirname(file.path), app);
  return workload ? reader(file, workload) : [];
}

// Framework config says which framework an app uses and, sometimes, its port and database.
export const frameworkDetector: Detector = {
  type: 'framework-settings',
  tiers: ['configured', 'inferred'],
  files: ['angular.json', 'manage.py', '**/config/application.rb', '**/src/main/resources/application.properties',
    '**/src/main/resources/application.yml', '**/src/main/resources/application.yaml', 'Program.cs', '**/Properties/launchSettings.json'],
  present: ['next.config.*', 'nuxt.config.*', 'vite.config.*'],
  detect: ({ files, present, app, warn }) => eachFile([...files, ...present.map((path) => ({ path, text: '' }))]
    .filter(({ path }) => sources.some(([name]) => name.test(basename(path)))), warn, (file) => read(file, app)),
};
