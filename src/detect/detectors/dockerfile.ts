import type { Detector, Lookup } from '../port.ts';
import type { Content, Warn } from '../text.ts';
import { fact } from '../facts.ts';
import { runtimeOfImage } from '../hints.ts';
import { basename, dirname, eachFile, invalidFile, workloadId } from '../text.ts';

// Joins continued lines and drops comments and here-document bodies. An instruction keeps the line
// it starts on.
function instructions(text: string) {
  const found = [];
  let open = null;
  let heredoc = null;
  for (const [index, raw] of text.split('\n').entries()) {
    const row = raw.replace(/\r$/, '');
    if (heredoc) {
      if (row.trim() === heredoc) heredoc = null;
      continue;
    }
    if (/^\s*#/.test(row) || (!open && !row.trim())) continue;
    const part = row.replace(/\\\s*$/, '').trim();
    if (open) open.rest += ` ${part}`;
    else {
      const [, name = '', rest = ''] = /^(\S+)\s*(.*)$/.exec(part) ?? [];
      open = { name: name.toUpperCase(), rest, line: index + 1 };
    }
    if (/\\\s*$/.test(row)) continue;
    heredoc = /<<-?["']?([A-Za-z_]\w*)["']?/.exec(open.rest)?.[1] ?? null;
    found.push(open);
    open = null;
  }
  return open ? [...found, open] : found;
}

// Fills in `$NAME`, `${NAME}` and `${NAME:-default}` from ARG defaults. Returns undefined when a
// name has no known value, because the build decides it.
function expand(text: string, args: Map<string, string>) {
  let known = true;
  const filled = text.replace(/\$(?:\{(\w+)(?::-([^}$]*))?\}|(\w+))/g, (_all: string, braced: string | undefined, fallback: string | undefined, bare: string) => {
    const value = args.get(braced ?? bare) ?? fallback;
    if (value === undefined) known = false;
    return value ?? '';
  });
  return known ? filled : undefined;
}

const unquote = (text: string) => text.replace(/^(["'])(.*)\1$/, '$2');

// The exec form is a JSON array. Anything else is the shell form and is kept as written.
function commandOf(rest: string) {
  try {
    const parts: unknown = JSON.parse(rest);
    if (Array.isArray(parts) && parts.every((part: unknown): part is string => typeof part === 'string')) {
      return parts.map((part) => (/\s/.test(part) ? JSON.stringify(part) : part)).join(' ');
    }
  } catch { /* The shell form. */ }
  return rest;
}

const envKeys = (rest: string) => (/^[A-Za-z_]\w*=/.test(rest)
  ? [...rest.matchAll(/(?:^|\s)([A-Za-z_]\w*)=(?:"(?:[^"\\]|\\.)*"|'[^']*'|(?:\\.|\S)*)/g)].map(([, key]) => key)
  : [/^[A-Za-z_]\w*/.exec(rest)?.[0]].filter(Boolean));

interface Base { image: string; line: number }
interface Command { text: string; line: number }
interface PathAt { path: string; line: number }
interface Stage {
  base: Base | undefined; from: number;
  ports: {port: number; line: number}[]; keys: {key: string; line: number}[];
  command?: Command | undefined; entrypoint?: Command;
  workdir?: PathAt | undefined; health?: PathAt | undefined;
}
const newStage = (base?: Base) => ({ base, ports: [], keys: [] });

// Reads the stages in order and returns the last one. A stage built from an earlier stage starts
// with everything that stage set.
function finalStage(file: Content, warn: Warn) {
  const args = new Map<string, string>();
  const stages = new Map<string, Stage>();
  let stage: Stage | undefined;
  for (const { name, rest, line } of instructions(file.text)) {
    if (name === 'ARG') {
      // Only a plain default is used. A default that names another variable is left unknown.
      for (const [, key, value] of rest.matchAll(/(?:^|\s)([A-Za-z_]\w*)=("[^"]*"|'[^']*'|\S*)/g)) {
        if (key && value !== undefined && !value.includes('$')) args.set(key, unquote(value));
      }
    } else if (name === 'FROM') {
      const [, written, alias] = /^(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?/i.exec(rest) ?? [];
      if (!written) throw invalidFile(file, line, 'FROM needs an image.');
      const image = expand(written, args);
      const parent = stages.get(image?.toLowerCase() ?? '');
      stage = parent
        ? { ...parent, ports: [...parent.ports], keys: [...parent.keys], from: line }
        : { ...newStage(image && image !== 'scratch' ? { image, line } : undefined), from: line };
      if (alias) stages.set(alias.toLowerCase(), stage);
    } else if (!stage) {
      throw invalidFile(file, line, 'Expected a FROM instruction first.');
    } else if (name === 'EXPOSE') {
      for (const token of rest.split(/\s+/).filter(Boolean)) {
        const [, port] = /^(\d+)(?:-\d+)?(?:\/(?:tcp|udp))?$/i.exec(expand(token, args) ?? '') ?? [];
        if (Number(port) >= 1 && Number(port) <= 65535) stage.ports.push({ port: Number(port), line });
        else if (!token.includes('$')) {
          warn({ code: 'DETECT_INVALID_FILE', message: 'EXPOSE needs a port number.', file: file.path, line });
        }
      }
    } else if (name === 'ENV') {
      stage.keys.push(...envKeys(rest).filter(key => key !== undefined).map((key) => ({ key, line })));
    } else if (name === 'CMD' && rest) {
      stage.command = { text: commandOf(rest), line };
    } else if (name === 'ENTRYPOINT' && rest) {
      stage.entrypoint = { text: commandOf(rest), line };
      stage.command = undefined; // As in Docker, a new ENTRYPOINT drops an inherited CMD.
    } else if (name === 'HEALTHCHECK') {
      // Only an HTTP probe names a path. The query part can hold a token, so it is cut off.
      const [, path = '/'] = /\bCMD\b.*?\bhttps?:\/\/[^\s/"']+(\/[^\s"'|;&)?#]*)?/i.exec(rest) ?? [undefined, null];
      stage.health = path && !path.includes('$') ? { path, line } : undefined;
    } else if (name === 'WORKDIR') {
      const path = expand(unquote(rest), args);
      const joined = path?.startsWith('/') || !stage.workdir ? path : `${stage.workdir.path.replace(/\/$/, '')}/${path}`;
      stage.workdir = joined ? { path: joined, line } : undefined;
    }
  }
  if (!stage) throw invalidFile(file, 1, 'Expected a FROM instruction.');
  return stage;
}

// `Dockerfile` describes its folder's workload. `Dockerfile.worker` and `worker.dockerfile`
// describe a workload of their own, so two files in one folder don't contradict each other.
function workloadOf(path: string, app: string | undefined) {
  const folder = workloadId(dirname(path), app);
  const name = basename(path);
  const variant = (/^Dockerfile\.(.+)$/i.exec(name) ?? /^(.+)\.dockerfile$/i.exec(name))?.[1]?.replace(/[^\w.-]+/g, '-');
  return !folder || !variant ? folder : folder === 'web' ? variant : `${folder}-${variant}`;
}

function read(file: Content, app: string | undefined, serviceOf: Lookup, warn: Warn) {
  const workload = workloadOf(file.path, app);
  // `Dockerfile.dockerignore` is an ignore list that only shares the name.
  if (!workload || /\.dockerignore$/i.test(file.path)) return [];
  const stage = finalStage(file, warn);
  const facts = [fact('workload', { workload, path: dirname(file.path), workdir: stage.workdir?.path }, file, stage.from)];
  if (stage.base) {
    const { image, line } = stage.base;
    const runtime = runtimeOfImage(image);
    const need = runtime ? undefined : serviceOf(image);
    if (runtime) facts.push(fact('runtime-version', runtime, file, line, `FROM ${image}`));
    // An image built on a service image, such as postgres, is that service.
    if (need?.recipe) facts.push(fact('service-need', { service: need.service, version: need.version }, file, line, `FROM ${image}`));
  }
  const command = [stage.entrypoint, stage.command].filter(item => item !== undefined);
  if (command.length) {
    facts.push(fact('start-command', { workload, command: command.map(({ text }) => text).join(' ') }, file, command.at(-1)?.line));
  }
  facts.push(...stage.ports.map(({ port, line }) => fact('port', { workload, port }, file, line, `EXPOSE ${port}`)));
  // Key names only. The values stay in the file.
  facts.push(...stage.keys.map(({ key, line }) => fact('environment-key', { key, workload }, file, line)));
  if (stage.health) facts.push(fact('health-path', { workload, path: stage.health.path }, file, stage.health.line));
  return facts;
}

// A Dockerfile says how the app's image is built and started. Only the last stage is the image
// that runs. Nothing is built: the file is read as text.
export const dockerfileDetector: Detector = {
  type: 'dockerfile',
  tiers: ['declared'],
  scope: 'app',
  files: ['Dockerfile', 'Dockerfile.*', '*.dockerfile', '*.Dockerfile'],
  detect: ({ files, app, serviceOf, warn }) => eachFile(files, warn, (file) => read(file, app, serviceOf, warn)),
};
