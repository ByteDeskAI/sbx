import type { Tier, Kind } from './facts.ts';
import type { Merged } from './merge.ts';
import type { Machine } from './machine.ts';
import type { Reviewed, Subject, Match, Item, Service, App, Job, Binding } from './proposal.ts';
interface Tagged { image: string; version: string }
interface Recipes { match(image: string): {image: string; generated?: {key: string}[]} | undefined }
import { imageParts, repository, tagVersion } from './hints.ts';
import { frameworkServers, runtimeImages, runtimeOfCommand, serviceCatalog } from './services.ts';
import { satisfies } from './versions.ts';

// Matching: the repo says what it needs, the machine scan says what is available, and each need gets
// a runner with the rule that chose it. Nothing here reads a file, opens an engine or runs a tool.
//
// Rules, in the order they are tried:
//   declared-image    A workload that names an image runs as a container from it.
//   native-runtime    The app runs natively when the runtime the repo asks for is installed.
//   runtime-image     Otherwise it runs in the official runtime image, already local, with the tree
//                     mounted read-only. This needs the `mount` capability and a person's review.
//   service-recipe    A backing service runs as a container from its recipe, at the version the repo names.
//   service-image     The same for an image no recipe knows.
//   service-nearest   The same recipe at the nearest local version, as a decision.
//   job-app-runner    A migration or seed runs as a job in the app's own runner, before the app is ready.
//   env-connection    An environment key that names a drafted service binds to that run's address.
// A need no rule can meet becomes a decision. Nothing is ever pulled or installed to meet one.

export const decisionCodes = Object.freeze([
  'DETECT_CONFLICT', 'DETECT_RUNTIME_MISSING', 'DETECT_RUNTIME_VERSION', 'DETECT_IMAGE_NOT_LOCAL', 'DETECT_VERSION_NEAREST',
  'DETECT_MOUNT', 'DETECT_COMMAND', 'DETECT_JOB', 'DETECT_EXTERNAL_API', 'DETECT_ENVIRONMENT', 'DETECT_SUGGESTED', 'PROVIDER_UNBOUND',
]);

const idPattern = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const reviewed = (tier: Tier) => ['inferred', 'suggested'].includes(tier);
const sources = (fact: Merged) => fact.evidence.map(({ file, line }) => ({ file, line, tier: fact.tier }));
const agreeing = (fact: Merged) => fact.overridden.filter(({ agrees }) => agrees)
  .map(({ tier, source: { file, line } }) => ({ file, line, tier }));
const label = (name: string) => name.charAt(0).toUpperCase() + name.slice(1);

/** Splits a command into argv. Returns undefined for anything a shell would have to interpret. */
export function argvOf(command?: string): string[] | undefined {
  if (typeof command !== 'string' || !command.trim() || /[^A-Za-z0-9_@%+=:,./\s-]/.test(command)) return undefined;
  return command.trim().split(/\s+/);
}

const numbers = (version: string) => String(version).split('.').map(Number);
const gap = (a: string, b: string) => [0, 1, 2].map((index) => Math.abs((numbers(a)[index] ?? 0) - (numbers(b)[index] ?? 0)));
const byParts = (a: number[], b: number[]) => a.map((part, index) => part - (b[index] ?? 0)).find(Boolean) ?? 0;

// The local image of one repository whose version is closest to the wanted one, major first. With
// no version asked for, the newest local one.
function nearestImage(images: string[], name: string, wanted?: string) {
  const tagged = images.filter((image) => repository(image) === name)
    .map((image) => ({ image, version: tagVersion(imageParts(image).tag) })).filter((entry): entry is Tagged => !!entry.version);
  const order: (a: Tagged, b: Tagged) => number = wanted ? (a, b) => byParts(gap(a.version, wanted), gap(b.version, wanted))
    : (a, b) => byParts(gap(b.version, '0'), gap(a.version, '0'));
  return tagged.sort((a, b) => order(a, b) || (a.image < b.image ? -1 : 1))[0];
}

const local = (machine: Machine, image: string) => machine.images.some((entry) => entry === image ||
  (repository(entry) === repository(image) && imageParts(entry).tag === (imageParts(image).tag ?? 'latest')));

/**
 * Chooses a runner for every detected workload, service and job, and a binding for every
 * environment key, and records why. `report` is a detection report and `machine` a machine scan.
 * `recipes` is `{ match(image) }`.
 */
export function matchNeeds(report: Reviewed, machine: Machine, recipes: Recipes): Match {
  const facts = (kind: Kind) => report.facts.filter((fact) => fact.kind === kind);
  const one = (kind: Kind, subject: {workload: string} | {runtime: string}) => facts(kind)
    .find((fact) => 'workload' in subject ? fact.workload === subject.workload : fact.runtime === subject.runtime);
  const decisions = [...report.decisions];
  const decide = (code: string, fields: Subject, message: string) => decisions.push({ code, ...fields, message });
  const items: Item[] = [];
  const environment: Binding[] = [];
  const engine = machine.engines.find(({ port }) => port === 'runtime');
  const engineReady = engine?.status === 'ready';
  const frameworks = facts('framework').map(({ framework }) => framework);
  const unbound: string[] = [];

  // Backing services first: the app's environment and jobs refer to them.
  for (const need of facts('service-need')) {
    const id = need.service;
    if (!id) continue;
    const known = serviceCatalog[id] ?? {};
    const subject = { item: id, kind: 'service' as const };
    if (known.external) {
      decide('DETECT_EXTERNAL_API', { ...subject, evidence: need.evidence },
        `"${id}" is an outside API. Add a fake for it or exclude it with a reason. sbx never calls the real service.`);
      continue;
    }
    if (!idPattern.test(id) || need.conflicts?.length) continue; // An open DETECT_CONFLICT already names it.
    const wanted = need.image ?? (known.image && (need.version ? `${known.image}:${need.version}` : known.image));
    if (!wanted) {
      decide('DETECT_IMAGE_NOT_LOCAL', { ...subject, evidence: need.evidence },
        `No image is known for "${id}". Name one in the overlay.`);
      continue;
    }
    const recipe = recipes.match(wanted);
    const declared = one('port', { workload: id });
    const item: Service = {
      ...subject, id, why: '', runner: 'container', image: wanted, rule: recipe ? 'service-recipe' : 'service-image',
      tier: need.tier, review: reviewed(need.tier), evidence: sources(need), also: agreeing(need),
      ...(recipe && { recipe: recipe.image }), database: Boolean(known.database),
      port: declared?.port ? { target: declared.port, evidence: sources(declared) }
        : known.port ? { target: known.port, default: true } : undefined,
      // The name behind `${generated.<name>}` for each key the recipe generates.
      generated: (recipe?.generated ?? [])
        .map(({ key }) => ({ key, name: known.secrets?.[key] ?? `${id}-${key.toLowerCase().replaceAll('_', '-')}` })),
      machine: [],
    };
    item.why = `${id}: container ${wanted}${recipe ? `, ${recipe.image} recipe` : ''}, because ${need.tier} sources name it.`;
    if (!engineReady) {
      unbound.push(id);
    } else if (local(machine, wanted)) {
      item.machine.push(`${wanted} is local on ${engine.instance}`);
    } else {
      const nearest = nearestImage(machine.images, repository(wanted), need.version);
      if (nearest) {
        Object.assign(item, { image: nearest.image, rule: 'service-nearest', wanted });
        item.machine.push(`${wanted} is not local`, `${nearest.image} is local on ${engine.instance}`);
        item.why = `${id}: container ${nearest.image}, the nearest local version, because ${wanted} is not on the engine.`;
        decide('DETECT_VERSION_NEAREST', { ...subject, wanted, nearest: nearest.image, evidence: need.evidence },
          `${wanted} is not on the engine. ${nearest.image} is the nearest local version. Accept it, or pull ${wanted} yourself.`);
      } else {
        item.machine.push(`${wanted} is not local`);
        decide('DETECT_IMAGE_NOT_LOCAL', { ...subject, image: wanted, evidence: need.evidence },
          `${wanted} is not on the engine. Pull it yourself, or name a local image. sbx never pulls an image.`);
      }
    }
    items.push(item);
  }
  const backing = items.filter(item => item.kind === 'service');
  const services = new Map(backing.map(item => [item.id, item]));
  const databases = backing.filter(({ database }) => database);

  // The app itself.
  for (const workload of facts('workload')) {
    const id = workload.workload;
    if (!id || !idPattern.test(id) || services.has(id)) continue;
    const subject = { item: id, kind: 'app' as const };
    const start = one('start-command', { workload: id });
    const item: App = {
      ...subject, id, why: '', runner: 'native', rule: 'native-runtime', path: workload.path ?? '.', tier: workload.tier, review: reviewed(workload.tier),
      evidence: sources(start ?? workload), also: [], machine: [],
    };
    const declaredPort = facts('port').find((fact) => fact.workload === id && fact.port);
    if (workload.image && !workload.conflicts?.includes('image')) {
      Object.assign(item, { runner: 'container', rule: 'declared-image', image: workload.image, evidence: sources(workload),
        port: declaredPort && { target: declaredPort.port, evidence: sources(declaredPort) } });
      item.why = `${id}: container ${workload.image}, because a ${workload.tier} source names the image.`;
      if (!engineReady) unbound.push(id);
      else if (local(machine, workload.image)) item.machine.push(`${workload.image} is local on ${engine.instance}`);
      else {
        item.machine.push(`${workload.image} is not local`);
        decide('DETECT_IMAGE_NOT_LOCAL', { ...subject, image: workload.image, evidence: workload.evidence },
          `${workload.image} is not on the engine. Pull or build it yourself. sbx never pulls an image.`);
      }
      items.push(item);
      continue;
    }
    const argv = argvOf(start?.command);
    if (!argv) {
      decide('DETECT_COMMAND', { ...subject, evidence: (start ?? workload).evidence }, start
        ? `The start command of "${id}" needs a shell. Write it as an argv list in the overlay.`
        : `No start command was found for "${id}". Write its argv in the overlay.`);
      continue;
    }
    const versions = facts('runtime-version');
    const name = runtimeOfCommand(argv[0]) ?? (versions.length === 1 ? versions[0]?.runtime : undefined);
    const need = name ? one('runtime-version', { runtime: name }) : undefined;
    const wanted = need?.conflicts?.length ? undefined : need?.version;
    const found = name ? machine.runtimes[name] : undefined;
    const server = frameworks.map((framework) => framework ? frameworkServers[framework] : undefined).find(Boolean);
    // The file a person would open to see the version: a version file first, then any other source.
    const source = need?.evidence.find(({ detector }) => detector === 'runtime-versions') ??
      need?.evidence.find(({ detector }) => detector !== 'package-manifests') ?? need?.evidence[0];
    Object.assign(item, {
      argv, server, runtime: name && { name, wanted, found, source: wanted && source && { file: source.file, line: source.line } },
    });
    const asks = wanted && source ? `${source.file} asks for ${wanted}` : 'the repo names no version';

    if (!name || (found && satisfies(found.version, wanted))) {
      Object.assign(item, { runner: 'native', rule: 'native-runtime' });
      if (found) item.machine.push(`${name} ${found.version} at ${found.path}`);
      item.why = name && found ? `${id}: native, because ${label(name)} ${found.version} is installed and ${asks}.`
        : `${id}: native, because no runtime could be named for "${argv[0]}". Check that it is installed.`;
      if (!name) item.review = true;
      items.push(item);
      continue;
    }
    item.machine.push(found ? `${name} ${found.version} at ${found.path}` : `${name} is not on PATH`);
    const image = wanted && runtimeImages[name] && `${runtimeImages[name]}:${wanted}`;
    const mountable = engineReady && engine.capabilities?.includes('mount');
    if (image && mountable && local(machine, image)) {
      // The one rule that asks for a host path. It is drafted for review and always raised as a decision.
      const target = declaredPort?.port ?? server?.port ?? 3000;
      Object.assign(item, {
        runner: 'container', rule: 'runtime-image', image, mount: { path: item.path, target: '/workspace' }, review: true,
        port: { target, ...(declaredPort ? { evidence: sources(declaredPort) } : { default: true }) },
      });
      item.machine.push(`${image} is local on ${engine.instance}`);
      item.why = `${id}: container ${image} with the tree mounted read-only, because ${found
        ? `${label(name)} ${found.version} is installed and ${asks}` : `${label(name)} is not installed`}.`;
      decide('DETECT_MOUNT', { ...subject, image, mount: item.mount, evidence: (start ?? workload).evidence },
        `"${id}" would run in ${image} with ${item.path === '.' ? 'the tree' : `"${item.path}"`} mounted read-only at ` +
        '/workspace. The container can read every file there. Approve the mount in trust review, or install ' +
        `${label(name)} ${wanted}.`);
      items.push(item);
      continue;
    }
    Object.assign(item, { runner: 'native', rule: 'native-runtime', unmet: true });
    const fallback = image ? ` or make ${image} local for the runtime-image fallback` : '';
    if (found) {
      item.why = `${id}: undecided, because ${label(name)} ${found.version} is installed and ${asks}.`;
      decide('DETECT_RUNTIME_VERSION', { ...subject, runtime: name, wanted, found: found.version, evidence: (need ?? workload).evidence },
        `${label(name)} ${found.version} is installed and ${asks}. Install ${label(name)} ${wanted}${fallback}. ` +
        'sbx installs nothing.');
    } else {
      item.why = `${id}: undecided, because ${label(name)} is not installed.`;
      const evidence = (need ?? start ?? workload).evidence;
      decide('DETECT_RUNTIME_MISSING', { ...subject, runtime: name, ...(wanted && { wanted }), evidence },
        `${label(name)} is not installed. Install ${label(name)}${wanted ? ` ${wanted}` : ''}${fallback}. sbx installs nothing.`);
    }
    items.push(item);
  }
  if (unbound.length) {
    const fields = { ...(engine?.type && { engine: engine.type }), ...(engine?.code && { reason: engine.code }) };
    decide('PROVIDER_UNBOUND', { kind: 'engine', items: unbound, ...fields },
      `No container engine answered, so ${unbound.join(', ')} cannot be matched. Set up ${engine?.type ?? 'docker'}: pass ` +
      '--docker-socket, or define an instance in machine settings.');
  }
  const apps = items.filter(item => item.kind === 'app');

  // Migrations and seeds run in the app's own runner, before it is ready.
  const jobs: Job[] = [];
  for (const [kind, name] of [['migration-job', 'migrate'], ['seed-job', 'seed']] as const) {
    for (const job of facts(kind)) {
      const id = job.job;
      if (!id) continue;
      const owner = apps.find((app) => id === (app.id === 'web' ? name : `${app.id}-${name}`)) ??
        (apps.length === 1 ? apps[0] : undefined);
      const subject = { item: id, kind: 'job' as const };
      const argv = job.conflicts?.length ? undefined : argvOf(job.command);
      if (!idPattern.test(id) || !argv || owner?.runner !== 'native') {
        decide('DETECT_JOB', { ...subject, evidence: job.evidence }, !argv
          ? `No runnable command is known for the ${name} job "${id}". Write its argv, or use a seeder for the database.`
          : `The ${name} job "${id}" has no native app to run beside. Choose how it runs.`);
        continue;
      }
      const earlier = jobs.filter((other) => other.owner === owner.id).map((other) => other.id);
      const item: Job = {
        ...subject, id, runner: 'native', rule: 'job-app-runner', stage: 'beforeReady', argv, owner: owner.id, path: owner.path,
        needs: [...earlier, ...databases.map((service) => service.id)], tier: job.tier, review: reviewed(job.tier),
        evidence: sources(job), also: [], machine: [],
        why: `${id}: job in the runner of ${owner.id}, before it is ready, because ${job.evidence[0]?.file} is a ${name} file.`,
      };
      jobs.push(item);
      items.push(item);
    }
  }
  for (const app of apps) {
    const own = jobs.filter((job) => job.owner === app.id);
    const covered = new Set(own.flatMap((job) => job.needs));
    // The last job of the chain stands for the ones before it.
    app.needs = [...own.slice(-1).map((job) => job.id), ...[...services.keys()].filter((id) => !covered.has(id))];
  }

  // Environment keys. A name is all detection has: a value is never read.
  const bound = new Map<string, Binding>();
  for (const fact of facts('environment-key')) {
    const { key } = fact;
    if (!key) continue;
    const service = fact.workload && services.get(fact.workload);
    const evidence = sources(fact);
    const from = fact.evidence[0]?.file;
    if (service) {
      const secret = service.generated.find((entry) => entry.key === key);
      if (secret) secret.evidence = evidence;
      else {
        decide('DETECT_ENVIRONMENT', { item: key, kind: 'environment', workload: service.id, evidence: fact.evidence },
          `${key} (from ${from}) is set for ${service.id}. Its value was not read. Choose a value, or leave it out.`);
      }
      continue;
    }
    const owners = fact.workload ? apps.filter((app) => app.id === fact.workload) : apps;
    const target = [...services.values()].filter((entry) => serviceCatalog[entry.id]?.keys?.test(key));
    const generic = /^(?:DATABASE|DB)_UR[LI]$/.test(key) && !target.length ? databases : target;
    const secretFor = [...services.values()].find((entry) => entry.generated.some((secret) => secret.key === key));
    if (!fact.workload && secretFor) {
      const targetSecret = secretFor.generated.find(secret => secret.key === key);
      if (targetSecret) targetSecret.evidence = evidence;
      continue;
    }
    if (!owners.length || generic.length !== 1 || !generic[0]?.port || bound.has(key)) {
      if (bound.has(key)) continue;
      decide('DETECT_ENVIRONMENT', { item: key, kind: 'environment', evidence: fact.evidence }, generic.length > 1
        ? `${key} (from ${from}) could mean ${generic.map(({ id }) => id).join(' or ')}. Choose one.`
        : `${key} (from ${from}). Choose drop, or bind to a fake.`);
      continue;
    }
    const [provider] = generic;
    const row: Binding = {
      key, service: provider.id, rule: 'env-connection', tier: fact.tier, review: reviewed(fact.tier), evidence,
      workloads: owners.map(({ id }) => id),
      why: `${key}: bound to the run's ${provider.id} address, because ${from} names the key and it matches ${provider.id}.`,
    };
    bound.set(key, row);
    environment.push(row);
  }
  const order = ['app', 'service', 'job'];
  return { items: items.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind)), environment, decisions };
}
