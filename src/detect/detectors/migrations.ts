import type { Detector, Contribution } from '../port.ts';
import type { Content } from '../text.ts';
import { fact } from '../facts.ts';
import { databaseFor, databaseOfUrl } from '../hints.ts';
import { basename, dirname, eachFile, folderAbove, invalidFile, isObject, jobId, keyLine, lineAt, lines, parseJson,
  workloadId } from '../text.ts';

const script = '[cm]?[jt]s';
const under = (suffix: string) => new RegExp(`^(?:(.*?)/)??${suffix}$`);

// A tool's files, by path. The first group is the app folder. A path is only a name here: these
// files are never opened. `command` is the tool's usual command, shown to the user and never run.
interface Job { tool: string; kind: 'migration-job' | 'seed-job'; needs?: string; fallback?: boolean }
interface Tool extends Job { path: RegExp; command?: string | ((arg: string) => string) }
interface Hit extends Job { path: string; folder: string; command?: string | undefined }
const tools: Tool[] = [
  { tool: 'prisma', kind: 'migration-job', path: under('prisma/migrations/.+\\.sql'), command: 'npx prisma migrate deploy' },
  { tool: 'prisma', kind: 'seed-job', path: under(`prisma/seed\\.${script}`), command: 'npx prisma db seed' },
  { tool: 'knex', kind: 'migration-job', path: under(`knexfile\\.${script}`), command: 'npx knex migrate:latest' },
  { tool: 'knex', kind: 'seed-job', path: under(`seeds/[^/]+\\.${script}`), needs: 'knex', command: 'npx knex seed:run' },
  { tool: 'sequelize', kind: 'migration-job', path: under('\\.sequelizerc'), command: 'npx sequelize-cli db:migrate' },
  { tool: 'sequelize', kind: 'seed-job', path: under(`seeders/[^/]+\\.${script}`), needs: 'sequelize',
    command: 'npx sequelize-cli db:seed:all' },
  { tool: 'typeorm', kind: 'migration-job', path: under(`(?:ormconfig\\.(?:json|ya?ml|${script})|(?:src/)?data-source\\.${script})`),
    command: 'npx typeorm migration:run' },
  { tool: 'drizzle', kind: 'migration-job', path: under(`drizzle\\.config\\.${script}`), command: 'npx drizzle-kit migrate' },
  { tool: 'alembic', kind: 'migration-job', path: under('alembic\\.ini'), command: 'alembic upgrade head' },
  { tool: 'rails', kind: 'migration-job', path: under('db/migrate/[^/]+\\.rb'), command: 'bin/rails db:migrate' },
  { tool: 'rails', kind: 'seed-job', path: under('db/seeds\\.rb'), command: 'bin/rails db:seed' },
  { tool: 'flyway', kind: 'migration-job', path: under('(?:flyway\\.(?:conf|toml)|(?:src/main/resources/)?db/migration/V[^/]*\\.sql)'),
    command: 'flyway migrate' },
  { tool: 'liquibase', kind: 'migration-job', command: 'liquibase update',
    path: under('(?:liquibase\\.properties|(?:src/main/resources/)?db/changelog/[^/]+\\.(?:ya?ml|xml|json|sql))') },
  { tool: 'golang-migrate', kind: 'migration-job', path: under('((?:(?:db|database|sql)/)?migrations)/[^/]+\\.up\\.sql'),
    command: (folder) => `migrate -path ${folder} -database $DATABASE_URL up` },
  // Plain SQL files with no tool that owns them. There is no usual command, so none is given.
  { tool: 'sql', kind: 'migration-job', path: under('(?:(?:db|database|sql)/)?migrations/[^/]+\\.sql'), fallback: true },
  { tool: 'sql', kind: 'seed-job', path: under('(?:(?:(?:db|database|sql)/)?seeds/[^/]+|seeds?)\\.sql'), fallback: true },
];

// Django keeps migrations in each of its apps. They belong to the nearest folder with manage.py.
function django(paths: string[]): Hit[] {
  const projects = paths.filter((path) => basename(path) === 'manage.py').map(dirname);
  return paths.filter((path) => /(?:^|\/)migrations\/\d[^/]*\.py$/.test(path)).flatMap((path) => {
    const owner = projects.filter((folder) => folder === '.' || path.startsWith(`${folder}/`)).sort((a, b) => b.length - a.length)[0];
    return owner ? [{ tool: 'django', kind: 'migration-job', folder: owner, path, command: 'python manage.py migrate' }] : [];
  });
}

function jobs(paths: string[], app: string | undefined) {
  const hits = [...django(paths), ...paths.flatMap((path) => tools.flatMap((entry) => {
    const match = entry.path.exec(path);
    if (!match) return [];
    const command = typeof entry.command === 'function' ? entry.command(match[2] ?? '') : entry.command;
    return [{ ...entry, folder: match[1] ?? '.', path, command }];
  }))];
  // One job per tool and folder, with the first file as its evidence.
  const first = new Map<string, Hit>();
  for (const hit of hits) {
    const key = JSON.stringify([hit.folder, hit.kind, hit.tool]);
    if (!first.has(key)) first.set(key, hit);
  }
  const found = [...first.values()];
  // A seed folder counts for a tool only beside that tool's own config file.
  const has = (folder: string, tool: string) => found.some((hit) => hit.folder === folder && hit.tool === tool && hit.kind === 'migration-job');
  return found
    .filter((hit) => !hit.needs || has(hit.folder, hit.needs))
    .filter((hit) => !hit.fallback || !found.some((other) => !other.fallback && other.folder === hit.folder && other.kind === hit.kind &&
      (!other.needs || has(other.folder, other.needs))))
    .flatMap(({ folder, kind, path, command }) => {
      const workload = workloadId(folder, app);
      const job = workload && jobId(workload, kind === 'seed-job' ? 'seed' : 'migrate');
      return job ? [fact(kind, { job, command }, { path })] : [];
    });
}

const need = (service: string | undefined, file: Content, line: number, quote: string) => (service ? [fact('service-need', { service }, file, line, quote)] : []);

// The provider of the `datasource` block. The `url` line beside it is never used.
function prisma(file: Content) {
  let open = 0;
  for (const { text, line } of lines(file.text)) {
    if (/^datasource\s+\w+\s*\{/.test(text)) open = line;
    else if (open && text.startsWith('}')) return [];
    const [, provider] = (open && /^provider\s*=\s*"([\w-]+)"/.exec(text)) || [];
    if (provider) return need(databaseFor(provider), file, line, `provider = "${provider}"`);
  }
  if (open) throw invalidFile(file, open, 'The datasource block is never closed.');
  return [];
}

// The kind of database at the start of a connection URL. The rest of the URL can hold a password,
// so it is never read past the scheme and never quoted.
const urlKind = (key: RegExp) => (file: Content) => lines(file.text).flatMap(({ text, line }) => {
  const [, name, url] = /^([\w.-]+)\s*[=:]\s*(\S+)/.exec(text) ?? [];
  return url && key.test(name ?? '') ? need(databaseOfUrl(url), file, line, `${name} ${databaseOfUrl(url)}`) : [];
}).slice(0, 1);

const databaseYml = (file: Content) => [...new Map(lines(file.text).flatMap(({ text, line }) => {
  const service = databaseFor(/^adapter:\s*["']?([\w-]+)/.exec(text)?.[1] ?? '');
  return service ? [[service, fact('service-need', { service }, file, line, text)] as const] : [];
}).reverse()).values()];

function drizzle(file: Content) {
  const match = /\bdialect\s*:\s*["'](\w+)["']/.exec(file.text);
  return match ? need(databaseFor(match[1]), file, lineAt(file.text, match.index), `dialect: "${match[1]}"`) : [];
}

function ormconfig(file: Content) {
  const data = parseJson(file, { comments: true });
  const [entry] = [data].flat();
  if (!isObject(entry)) throw invalidFile(file, 1, 'Expected a JSON object.');
  return need(databaseFor(String(entry['type'] ?? '')), file, keyLine(file.text, 'type'), `"type": "${entry['type']}"`);
}

function packageJson(file: Content, app: string | undefined) {
  let data;
  try { data = parseJson(file); } catch { return []; } // The manifest detector reports a broken package.json.
  const workload = workloadId(dirname(file.path), app);
  if (!isObject(data) || !isObject(data['prisma']) || typeof data['prisma']['seed'] !== 'string' || !workload) return [];
  return [fact('seed-job', { job: jobId(workload, 'seed'), command: 'npx prisma db seed' }, file, keyLine(file.text, 'seed', 'prisma'))];
}

const readers: [RegExp, string, (file: Content, app: string | undefined) => Contribution[]][] = [
  [/^schema\.prisma$/, 'prisma/', prisma], [/^alembic\.ini$/, '', urlKind(/^sqlalchemy\.url$/)],
  [/^database\.yml$/, 'config/', databaseYml], [/^flyway\.(?:conf|toml)$/, '', urlKind(/^(?:flyway\.)?url$/)],
  [/^liquibase\.properties$/, '', urlKind(/^url$/)], [/^drizzle\.config\./, '', drizzle], [/^ormconfig\.json$/, '', ormconfig],
  [/^package\.json$/, '', packageJson],
];

function read(file: Content, app: string | undefined) {
  const [, marker, reader] = readers.find(([name]) => name.test(basename(file.path))) ?? [];
  const folder = marker ? folderAbove(file.path, marker + basename(file.path)) : dirname(file.path);
  // With an app chosen, another app's database says nothing about this one.
  return reader && (!app || ['.', app].includes(folder)) ? reader(file, app) : [];
}

// Migration and seed folders show which jobs must run before the app is ready. The schema and
// config files beside them name the kind of database.
export const migrationsDetector: Detector = {
  type: 'migrations',
  tiers: ['configured'],
  files: ['**/prisma/schema.prisma', 'alembic.ini', '**/config/database.yml', 'flyway.conf', 'flyway.toml', 'liquibase.properties',
    'drizzle.config.*', 'ormconfig.json', 'package.json'],
  present: ['**/prisma/migrations/**/*.sql', '**/prisma/seed.*', 'knexfile.*', '.sequelizerc', 'ormconfig.*', 'data-source.*', 'manage.py',
    '**/migrations/*.py', '**/migrations/*.sql', '**/db/migrate/*.rb', '**/db/seeds.rb', '**/db/migration/*.sql', '**/db/changelog/*',
    '**/seeds/*', '**/seeders/*', 'seed.sql', 'seeds.sql'],
  async detect({ files, present, app, warn }) {
    const paths = [...new Set([...files.map(({ path }) => path), ...present])].sort();
    return [...jobs(paths, app), ...await eachFile(files, warn, (file) => read(file, app))];
  },
};
