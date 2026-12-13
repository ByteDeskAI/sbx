import type { App, Service, Job, Citation, Item, Match, Row } from './proposal.ts';
import type { Tier } from './facts.ts';
interface Bind {key: string; value: string; comment: string}
function connection(id: string, native: boolean): string {
  const url = serviceCatalog[id]?.url;
  if (!url) throw new TypeError('Missing service address for ' + id);
  return url(id, native);
}
import { scriptRunners, serviceCatalog } from './services.ts';

// Writes the draft overlay as text. YAML is written by hand here because the comments are the
// point: every line that came from a file says which file, which line and which tier.

export const draftVersion = 'sandbox/v1alpha2';

const ref = (path: string) => '$' + `{${path}}`;
const printable = (text: string) => String(text).replace(/[^\x20-\x7e]/g, '?');
// A plain YAML scalar only when it cannot be read as anything but that text.
const plain = (text: string) => /^(?:[A-Za-z_]|\.{0,2}\/(?=[A-Za-z0-9_])|-(?=[A-Za-z-]))[A-Za-z0-9_./:@-]*$/.test(text) &&
  !/:$|^(?:true|false|null|yes|no|on|off)$/i.test(text);
const scalar = (value: string | undefined) => (plain(String(value)) ? String(value) : JSON.stringify(String(value)));
const list = (values: string[]) => `[${values.map(scalar).join(', ')}]`;
const cite = ({ file, line, tier }: Citation) => `${printable(file)}:${line} (${tier})`;

function evidence(item: Item, note?: string) {
  const also = item.also?.length ? `; also ${item.also.map(cite).join(', ')}` : '';
  return `${item.review ? 'REVIEW: ' : ''}evidence: ${item.evidence.map(cite).join(', ')}${also}${note ? `; ${note}` : ''}`;
}

// The comment starts in one column, as far as the line allows.
const line = (indent: number, text: string, comment?: string) => {
  const code = ' '.repeat(indent) + text;
  return comment ? `${code.padEnd(23)}  # ${comment}` : code;
};

function runtimeNote({ runtime, rule, unmet }: App) {
  if (!runtime?.name) return 'no runtime could be named, check the executable';
  const { name, found, source } = runtime;
  const asked = source ? `${printable(source.file)}:${source.line}` : undefined;
  if (rule === 'runtime-image') {
    return `${name} ${found ? `${found.version} does not match ${asked}` : 'is not installed'}, so it runs in the runtime image`;
  }
  if (unmet) return `DECISION NEEDED: ${name} ${found ? `${found.version} does not match ${asked}` : 'is not installed'}`;
  if (!found) throw new TypeError('Missing runtime for ' + name);
  return asked ? `${name} ${found.version} matches ${asked}` : `${name} ${found.version} found`;
}

/** The argv of an app, with the port its server should listen on where the framework has a flag for it. */
export function appArgv(item: App): string[] {
  const { argv, server, runner, id, port } = item;
  if (!argv) throw new TypeError('Missing command for ' + id);
  if (!server) return argv;
  const separator = scriptRunners.includes(argv[0] ?? '') && argv[1] === 'run' ? ['--'] : [];
  if (runner !== 'native' && !port) throw new TypeError('Missing port for ' + id);
  return runner === 'native' ? [...argv, ...separator, server.portFlag, ref(`services.${id}.hostPort`)]
    : [...argv, ...separator, server.portFlag, String(port?.target), ...server.hostFlag];
}

function service(item: App | Service) {
  const rows = [`  ${item.id}:`];
  if (item.kind === 'app' && item.runner === 'native') {
    rows.push(line(4, 'run: native', evidence(item, runtimeNote(item))));
    rows.push(line(4, `argv: ${list(appArgv(item))}`));
    if (item.path !== '.') rows.push(line(4, `cwd: ${scalar(item.path)}`, 'the folder that holds the app'));
    rows.push(line(4, 'endpoint: {port: auto}', 'the run chooses the port and passes it as SBX_PORT'));
  } else {
    const note = item.kind === 'app' && item.rule === 'runtime-image' ? runtimeNote(item)
      : item.rule === 'service-nearest' ? `DECISION NEEDED: ${item.wanted} is not local, this is the nearest`
        : item.recipe ? `${item.recipe} recipe` : undefined;
    rows.push(line(4, 'run: container', evidence(item, note)));
    rows.push(line(4, `image: ${scalar(item.image)}`));
    if (item.mount) {
      rows.push(line(4, `mount: {path: ${scalar(item.mount.path)}, target: ${item.mount.target}}`,
        'REVIEW: gives the container this directory of the tree, read-only. Needs the mount capability.'));
    }
    if (item.argv) rows.push(line(4, `argv: ${list(appArgv(item))}`));
    if (item.port) {
      rows.push(line(4, `endpoint: {port: ${item.port.target}}`, item.port.evidence
        ? `evidence: ${item.port.evidence.map(cite).join(', ')}` : 'REVIEW: the usual port, no file names it'));
    }
  }
  if (item.needs?.length) rows.push(line(4, `needs: ${list(item.needs)}`));
  return rows;
}

function job(item: Job) {
  return [
    `  ${item.id}:`, line(4, `stage: ${item.stage}`, evidence(item)), line(4, `argv: ${list(item.argv)}`),
    ...(item.path !== '.' ? [line(4, `cwd: ${scalar(item.path)}`)] : []),
    ...(item.needs.length ? [line(4, `needs: ${list(item.needs)}`)] : []),
  ];
}

const rule = (ids: string[], binds: Bind[]) => [
  `  - services: ${list(ids)}`, '    bind:',
  ...binds.flatMap(({ key, value, comment }) => [`      # ${comment}`, `      ${scalar(key)}: ${JSON.stringify(value)}`]),
];

/**
 * Turns a matching result into the text of a sandbox/v1alpha2 overlay. Open decisions are listed
 * first, as comments. No value from a repo file is written: environment entries hold key names and
 * references only.
 */
export function draftOverlay({ items, environment, decisions }: Match): string {
  const apps = items.filter(item => item.kind === 'app');
  const services = items.filter(item => item.kind === 'service');
  const jobs = items.filter(item => item.kind === 'job');
  const rules = [];
  for (const app of apps) {
    const native = app.runner === 'native';
    const mine = environment.filter(({ workloads }) => workloads.includes(app.id));
    const binds = mine.map(({ key, service: id, review, evidence: sources }) => ({
      key, value: connection(id, native),
      comment: `${review ? 'REVIEW: ' : ''}evidence: ${sources.map(cite).join(', ')}; matched to ${id}`,
    }));
    // A server with no known port flag is told its port the usual way.
    if (app.argv && !app.server && !binds.some(({ key }) => key === 'PORT')) {
      const comment = 'REVIEW: most servers read PORT, no file says this one does';
      if (native) binds.push({ key: 'PORT', value: ref(`services.${app.id}.hostPort`), comment });
      else if (app.port) binds.push({ key: 'PORT', value: String(app.port.target), comment });
    }
    // A job runs in the app's runner, so it gets the app's environment.
    const beside = jobs.filter(({ owner }) => native && owner === app.id).map(({ id }) => id);
    if (binds.length) rules.push(rule([app.id, ...beside], binds));
  }
  for (const item of services.filter(({ generated }) => generated?.length)) {
    rules.push(rule([item.id], item.generated.map(({ key, name, evidence: sources }) => ({
      key, value: ref(`generated.${name}`),
      comment: `${sources ? `evidence: ${sources.map(cite).join(', ')}; ` : ''}${item.recipe} recipe generates it, ` +
        'a value is never read',
    }))));
  }
  const open = decisions.map(({ code, message }) => `# DECISION NEEDED (${code}): ${printable(message)}`);
  const keys = decisions.filter(({ code }) => code === 'DETECT_ENVIRONMENT')
    .map(({ message }) => `  # DECISION NEEDED: ${printable(message)}`);
  return [
    '# Drafted by sbx init --detect from the files named below. Nothing was run.',
    '# Review every line. A line marked REVIEW is a guess. Then run trust review and enroll.',
    ...(open.length ? ['#', ...open] : []),
    `apiVersion: ${draftVersion}`, 'source: {kind: detected}',
    ...(apps.length + services.length ? ['services:', ...[...apps, ...services].flatMap(service)] : []),
    ...(jobs.length ? ['jobs:', ...jobs.flatMap(job)] : []),
    ...(rules.length ? ['environment:', ...rules.flat(), ...keys] : keys.map((text) => text.trimStart())),
    '',
  ].join('\n');
}

const tierName = (tier: Tier) => tier.charAt(0).toUpperCase() + tier.slice(1);
const files = (sources: Citation[]) => [...new Set(sources.map(({ file }) => printable(file)))].join(', ');
const where = (sources: Citation[]) => sources.map(({ file, line: at }) => `${printable(file)} line ${at}`).join(', ');

/** The proposal as the rows of a table: the item, what is proposed, and the tier and evidence behind it. */
export function proposalTable({ items, environment, decisions }: Match): Row[] {
  const rows = items.map((item): Row => {
    const agrees = item.also?.length ? ` Agrees with ${files(item.also)}.` : '';
    const proof = `${tierName(item.tier)}: ${where(item.evidence)}.${agrees}`;
    if (item.kind === 'job') {
      const needs = item.needs.length ? `, needs ${item.needs.join(', ')}` : '';
      return { item: item.id, proposal: `Job \`${item.argv.join(' ')}\`, ${item.stage}${needs}`, tier: item.tier, evidence: proof };
    }
    if (item.runner === 'native') {
      if (!item.argv) throw new TypeError('Missing native command for ' + item.id);
      const { name, found, wanted, source } = item.runtime ?? {};
      const machine = item.unmet ? ` ${name} ${wanted ?? ''} is not installed.`.replace(/\s+/g, ' ')
        : found ? ` ${name} ${found.version} found${source ? `, matching ${printable(source.file)}` : ''}.` : '';
      return { item: item.id, proposal: `Native, \`${item.argv.join(' ')}\`, port bound to \`SBX_PORT\``, tier: item.tier,
        evidence: proof + machine };
    }
    const extras = [item.recipe && `${item.recipe} recipe`, item.generated?.length && 'generated password',
      item.mount && `tree mounted read-only at ${item.mount.target}`,
      item.rule === 'service-nearest' && `nearest to ${item.wanted}`]
      .filter(Boolean).map((text) => `, ${text}`).join('');
    return { item: item.id, proposal: `Container \`${item.image}\`${extras}`, tier: item.tier, evidence: proof };
  });
  for (const { key, service: id, tier, evidence: sources } of environment) {
    const secret = Object.keys(serviceCatalog[id]?.secrets ?? {}).length ? ' and generated password' : '';
    rows.push({ item: key, proposal: `Bind to the run's ${id} address${secret}`, tier,
      evidence: `${tierName(tier)}: key from ${files(sources)}, matched to ${id}.` });
  }
  for (const choice of decisions) {
    if (choice.code !== 'DETECT_ENVIRONMENT' || !('item' in choice) || !choice.item) continue;
    const { code, item, message } = choice;
    rows.push({ item, proposal: 'Open decision: drop, or bind to a fake', code, evidence: printable(message) });
  }
  return rows;
}
