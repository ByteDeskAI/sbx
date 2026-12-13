import type { Detector } from '../port.ts';
import type { Content } from '../text.ts';
import { fact } from '../facts.ts';
import { serviceFor } from '../hints.ts';
import { basename, eachFile } from '../text.ts';

const scoped = '(?:@[\\w.-]+\\/)?[\\w.-]+';

// Each lockfile gives its package manager by name alone. `entry` finds a package name on one line,
// so a lockfile is scanned line by line and never parsed whole.
const npmEntry = new RegExp(`^\\s+"(?:[^"]*node_modules\\/)?(${scoped})":\\s*\\{`);
const lockfiles: Record<string, {ecosystem: string; manager: string; entry?: RegExp}> = {
  'package-lock.json': { ecosystem: 'node', manager: 'npm', entry: npmEntry },
  'npm-shrinkwrap.json': { ecosystem: 'node', manager: 'npm', entry: npmEntry },
  'pnpm-lock.yaml': { ecosystem: 'node', manager: 'pnpm', entry: new RegExp(`^\\s+['"]?\\/?(${scoped})(?:[@/]\\d[^:]*)?['"]?:`) },
  'yarn.lock': { ecosystem: 'node', manager: 'yarn', entry: new RegExp(`^"?(${scoped})@`) },
  'bun.lock': { ecosystem: 'node', manager: 'bun', entry: new RegExp(`^\\s+"(${scoped})":\\s*\\[`) },
  'bun.lockb': { ecosystem: 'node', manager: 'bun' }, // Binary. Its name is all it tells.
  'poetry.lock': { ecosystem: 'python', manager: 'poetry', entry: /^name\s*=\s*"([^"]+)"/ },
  'uv.lock': { ecosystem: 'python', manager: 'uv', entry: /^name\s*=\s*"([^"]+)"/ },
  'Pipfile.lock': { ecosystem: 'python', manager: 'pipenv', entry: /^\s+"([A-Za-z0-9][\w.-]*)":\s*\{/ },
  'Gemfile.lock': { ecosystem: 'ruby', manager: 'bundler', entry: /^ {4}([\w.-]+) \(/ },
  'go.sum': { ecosystem: 'go', manager: 'go', entry: /^(\S+)\s+v\d/ },
  'Cargo.lock': { ecosystem: 'rust', manager: 'cargo', entry: /^name\s*=\s*"([^"]+)"/ },
};

function read(file: Content) {
  const selected = lockfiles[basename(file.path)];
  if (!selected) return [];
  const { ecosystem, manager, entry } = selected;
  const facts = [fact('package-manager', { ecosystem, manager }, file)];
  if (!entry) return facts;
  const seen = new Set();
  const rows = file.text.split('\n');
  // A cut-off last line could name the wrong package.
  for (const [index, text] of (file.truncated ? rows.slice(0, -1) : rows).entries()) {
    const [, name] = entry.exec(text) ?? [];
    const service = name && serviceFor(ecosystem, ecosystem === 'python' ? name.toLowerCase().replace(/[._]+/g, '-') : name);
    if (!service || seen.has(service)) continue;
    seen.add(service);
    facts.push(fact('service-need', { service }, file, index + 1, name));
  }
  return facts;
}

// A lockfile lists what is installed, so a client library in it suggests a backing service.
// Lockfiles can be huge, so only the first part of each is read.
export const lockfileDetector: Detector = {
  type: 'lockfile-hints',
  tiers: ['inferred'],
  scope: 'app',
  prefix: true,
  files: Object.keys(lockfiles),
  detect: ({ files, warn }) => eachFile(files, warn, read),
};
