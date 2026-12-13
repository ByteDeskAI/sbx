import type { WiringOptions, Flags } from '../wiring/bindings.ts';
interface Query { names: string[]; args: string[] }
export interface Tool {path: string; version: string}
type Tools = Record<string, Tool>;
type Run = (path: string, args: string[], directories: string[]) => Promise<string | undefined>;
interface Engine {
  port: 'runtime'; instance?: string; type?: string; capabilities?: string[];
  status: 'missing' | 'ready'; identity?: string; code?: string; message?: string;
}
interface Engines { engine: Engine; images: string[] }
export interface Machine { version: 1; engines: Engine[]; runtimes: Tools; managers: Tools; images: string[] }
interface Scan {
  tree?: string; profile?: string | undefined; flags?: Flags | undefined; repositories?: string[];
  env?: NodeJS.ProcessEnv; run?: Run; wiring?: WiringOptions | undefined;
}
interface Probe { identify(): Promise<string>; images?(): Promise<string[]>; close?(): void }
function canProbe(engine: object): engine is Probe {
  return 'identify' in engine && typeof engine.identify === 'function';
}
import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { DiscoveryError } from '../errors.ts';
import { isWithin } from '../files.ts';
import { RunError } from '../run/errors.ts';
import { readTree } from '../tree.ts';
import { repository } from './hints.ts';

export const machineVersion = 1;

// The scan asks each tool one fixed question. The names and arguments are constants: nothing a repo
// holds can add a tool, change an argument or name a path.
const tool = (names: string[], args = ['--version']) => ({ names, args });
export const runtimeTools = Object.freeze({
  node: tool(['node']), python: tool(['python3', 'python']), ruby: tool(['ruby']), go: tool(['go'], ['version']),
  java: tool(['java']), rust: tool(['rustc']), php: tool(['php']), bun: tool(['bun']), deno: tool(['deno']),
});
export const managerTools = Object.freeze({
  npm: tool(['npm']), pnpm: tool(['pnpm']), yarn: tool(['yarn']), pip: tool(['pip3', 'pip']), poetry: tool(['poetry']),
  uv: tool(['uv']), bundler: tool(['bundle']), cargo: tool(['cargo']),
});

const timeoutMs = 3_000;
const maxOutput = 16 * 1024;

/**
 * The directories of `PATH` that a tool may be taken from: absolute, existing, and outside the tree.
 * A relative or empty entry means "the current folder", which could be the repo, so it is dropped.
 */
export async function safePath(root: string, env = process.env): Promise<string[]> {
  const kept: string[] = [];
  for (const entry of String(env['PATH'] ?? '').split(':')) {
    if (!isAbsolute(entry) || entry.includes('\0')) continue;
    const real = await realpath(entry).catch(() => null);
    if (!real || isWithin(root, real) || isWithin(root, entry) || kept.includes(real)) continue;
    if ((await stat(real).catch(() => null))?.isDirectory()) kept.push(real);
  }
  return kept;
}

const present = (path: string) => stat(path).then(() => true, () => false);
const entries = (path: string) => readdir(path).catch(() => []);

// macOS keeps placeholders in /usr/bin that offer to install the real tool when they are run. Asking
// one for its version would open that offer, so a placeholder counts as not installed.
async function placeholder(real: string) {
  if (process.platform !== 'darwin' || !real.startsWith('/usr/bin/')) return false;
  if (basename(real) === 'java') {
    const homes = ['/Library/Java/JavaVirtualMachines', join(homedir(), 'Library/Java/JavaVirtualMachines')];
    return !(await Promise.all(homes.map(entries))).flat().length;
  }
  return ['python3', 'pip3'].includes(basename(real)) &&
    !(await present('/Library/Developer/CommandLineTools')) && !(await present('/Applications/Xcode.app'));
}

// The first match on the path whose real file is also outside the tree. A link that leads into the
// repo is passed over, like the repo's own folders.
async function locate(root: string, directories: string[], names: string[]) {
  for (const directory of directories) {
    for (const name of names) {
      const real = await realpath(join(directory, name)).catch(() => null);
      if (!real || isWithin(root, real) || !(await stat(real).catch(() => null))?.isFile() || await placeholder(real)) continue;
      if (await access(real, constants.X_OK).then(() => true, () => false)) return join(directory, name);
    }
  }
  return undefined;
}

// Version managers that sit in front of a tool may fetch it on first use. These settings tell the
// common ones not to, so asking for a version never downloads or installs anything.
const offline = {
  COREPACK_ENABLE_NETWORK: '0', COREPACK_ENABLE_DOWNLOAD_PROMPT: '0', GOTOOLCHAIN: 'local', RUSTUP_AUTO_INSTALL: '0',
};

// No shell, a short time limit, bounded output, and an environment that names no preload, option or
// startup file. It starts outside the tree, so nothing is resolved against the repo.
const ask: Run = (path, args, directories) => new Promise((resolve) => {
  const env = { PATH: directories.join(':'), HOME: homedir(), LC_ALL: 'C', ...offline };
  execFile(path, args, { env, cwd: '/', timeout: timeoutMs, maxBuffer: maxOutput, shell: false, windowsHide: true },
    (error, stdout, stderr) => resolve(error ? undefined : `${stdout}\n${stderr}`));
});

const versionIn = (text?: string) => /(?:^|[^\d.])v?(\d+\.\d+(?:\.\d+)?)/.exec(text ?? '')?.[1];

async function tools(root: string, table: Record<string, Query>, directories: string[], run: Run): Promise<Tools> {
  const found: Tools = {};
  for (const [name, { names, args }] of Object.entries(table)) {
    const path = await locate(root, directories, names);
    if (!path) continue;
    const version = versionIn(await run(path, args, directories));
    if (version) found[name] = { path, version };
  }
  return found;
}


// Opens the bound engine and asks who it is, as `providers test` does. Nothing is created, pulled,
// started or removed. `repositories` limits the image list to the names the repo's needs mention.
async function engines({ tree, profile, flags = {}, repositories, wiring }: Scan): Promise<Engines> {
  const { resolveProviders } = await import('../wiring/index.ts');
  let providers;
  try {
    providers = await resolveProviders({ tree, profile, flags, ...wiring });
  } catch (error) {
    if (!(error instanceof DiscoveryError)) throw error;
    return { engine: { port: 'runtime', status: 'missing', code: String(error.code), message: error.message }, images: [] };
  }
  const { instance, capabilities } = providers.runtime;
  const entry = { port: 'runtime' as const, instance: instance.name, type: instance.type, capabilities };
  let engine: Probe | undefined;
  try {
    const candidate = providers.open('runtime');
    engine = candidate && canProbe(candidate) ? candidate : undefined;
    if (!engine) return { engine: { ...entry, status: 'missing', code: 'ENGINE_SOCKET_REQUIRED' }, images: [] };
    const identity = await engine.identify();
    const local = typeof engine.images === 'function' ? await engine.images() : [];
    const wanted = new Set(repositories);
    return {
      engine: { ...entry, status: 'ready', identity },
      images: [...new Set(local.filter((image) => wanted.has(repository(image))))].sort(),
    };
  } catch (error) {
    if (!(error instanceof RunError) && !(error instanceof DiscoveryError)) throw error;
    return { engine: { ...entry, status: 'missing', code: String(error.code), message: error.message }, images: [] };
  } finally {
    engine?.close?.();
  }
}

/**
 * Looks at what this machine has: the container engine bound through the wiring and whether it
 * answers, the images already on it, and the language runtimes and package managers on `PATH`.
 * It reads only. It installs nothing, pulls nothing and changes nothing, and it never runs a file
 * from the tree. `run`, `env` and `wiring` (where machine settings live) are seams for tests.
 */
export async function scanMachine(options: Scan = {}): Promise<Machine> {
  const { tree = process.cwd(), profile, flags = {}, repositories = [], env = process.env, run = ask, wiring } = options;
  const { root } = await readTree(tree);
  const directories = await safePath(root, env);
  const { engine, images } = await engines({ tree: root, profile, flags, repositories, wiring });
  return {
    version: machineVersion,
    engines: [engine],
    runtimes: await tools(root, runtimeTools, directories, run),
    managers: await tools(root, managerTools, directories, run),
    images,
  };
}
