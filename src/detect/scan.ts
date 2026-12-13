import type { Rule } from './ignore.ts';
export type Limits = { readonly [K in keyof typeof defaultLimits]: number };
type Limit = keyof Limits;
type Reason = 'env-template' | 'secret' | 'folder' | 'gitignored' | 'symlink' | 'depth' | 'special'
  | 'unreadable' | 'too-large' | 'other-app' | 'detector-limit';
export interface Hit { code: 'DETECT_LIMIT'; limit: Limit; message: string; file?: string }
interface Selection { envTemplates?: boolean }
export interface Content { path: string; text: string; truncated: boolean }
export interface Scan {
  files: string[];
  skipped: Partial<Record<Reason, number>>;
  hit: Hit[];
  read(path: string, prefixOnly?: boolean): Promise<Content | null>;
  skip(reason: Reason): void;
  reach(limit: Limit, message: string, file?: string): void;
  isTemplate(path: string): boolean;
}
import { constants } from 'node:fs';
import { open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { isIgnored, parseIgnore } from './ignore.ts';

// Conservative defaults. The design names the limits but gives no numbers.
export const defaultLimits = Object.freeze({
  maxEntries: 20_000, // directory entries looked at
  maxDepth: 16, // folders below the root
  maxFileBytes: 512 * 1024, // one file, read whole
  maxPrefixBytes: 256 * 1024, // the part of a lockfile that is read
  maxTotalBytes: 8 * 1024 * 1024, // every read together
  maxFacts: 2_000,
  maxDetectorFiles: 500, // files one detector is given
  maxMilliseconds: 10_000,
});

const maxIgnoreBytes = 64 * 1024;

// Folders that hold dependencies, build output or tool state. They are large and say nothing new.
const skippedFolders = new Set([
  '.git', '.hg', '.svn', 'node_modules', 'bower_components', 'jspm_packages', 'vendor', 'Pods', '.venv', 'venv',
  '__pycache__', '.tox', '.mypy_cache', '.pytest_cache', 'site-packages', 'target', 'dist', 'build', 'out', 'coverage',
  '.next', '.nuxt', '.svelte-kit', '.turbo', '.cache', '.parcel-cache', '.gradle', '.terraform', '.bundle', '.yarn',
  '.pnpm-store', '.idea', '.vscode', '.sbx',
]);
const secretFolders = new Set(['.ssh', '.aws', '.gnupg', '.kube', '.docker', '.azure', '.gcloud', 'secrets', '.secrets']);
const secretNames = [
  /^\.env(?:\..*)?$/i, /^\.envrc$/i, /\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ppk|asc|gpg|age)$/i,
  /^id_(?:rsa|dsa|ecdsa|ed25519)/i, /^\.(?:npmrc|yarnrc|yarnrc\.yml|netrc|pypirc|pgpass|htpasswd|dockercfg|git-credentials)$/i,
  /^_netrc$/i, /^credentials(?:\..*)?$/i, /^secrets?(?:\..*)?$/i, /\.tfvars(?:\.json)?$/i, /\.tfstate(?:\..*)?$/i,
  /^kubeconfig(?:\..*)?$/i, /^service[-_]?account.*\.json$/i, /^(?:master|credentials\.yml)\.(?:key|enc)$/i,
];
// A template holds key names and placeholder values. It stays unopened unless the user opts in.
const templateName = /^\.env\.(?:example|sample|template|dist|defaults)$/i;
const readableTemplate = /^\.env\.(?:example|sample|template|dist)$/;

/**
 * Reduces an env template to its key names before anything else sees it. A key line becomes `KEY=`,
 * a blank or comment line becomes empty and any other line becomes `?`. Line numbers are kept.
 */
export function templateKeys(text: string): string {
  let quote: string | null = null;
  return text.split('\n').map((raw) => {
    const line = raw.replace(/\r$/, '');
    if (quote) {
      // The rest of a quoted value that spans lines. It can look like a key line.
      if (line.includes(quote)) quote = null;
      return '';
    }
    const [, key, value = ''] = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line) ?? [];
    if (!key) return /^\s*(?:#.*)?$/.test(line) ? '' : '?';
    if ((value[0] === '"' || value[0] === "'") && !value.slice(1).includes(value[0])) quote = value[0];
    return `${key}=`;
  }).join('\n');
}

export function secretReason(name: string): 'secret' | 'env-template' | null {
  if (templateName.test(name)) return 'env-template';
  return secretNames.some((pattern) => pattern.test(name)) ? 'secret' : null;
}

const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

// Reads at most `max` bytes of a regular file and never follows a link.
async function readPrefix(path: string, max: number) {
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || typeof error.code !== 'string') throw error;
    if (['ENOENT', 'ELOOP', 'EACCES', 'EPERM', 'ENOTDIR', 'ENXIO'].includes(error.code)) return null;
    throw error;
  }
  try {
    const info = await file.stat();
    if (!info.isFile()) return null;
    const bytes = Buffer.alloc(Math.min(info.size, max) + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, null);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    const truncated = length > max;
    return { text: bytes.toString('utf8', 0, Math.min(length, max)), bytes: Math.min(length, max), truncated };
  } finally {
    await file.close();
  }
}

/**
 * Walks the tree once and lists the files a detector may be given. It opens only `.gitignore`
 * files. `read` then opens one listed file, within the byte limits.
 */
export async function scanTree(root: string, limits: Limits, { envTemplates = false }: Selection = {}): Promise<Scan> {
  const started = Date.now();
  const files: string[] = [];
  const templates = new Set<string>();
  const skipped: Scan['skipped'] = {};
  const hit: Hit[] = [];
  let entries = 0;
  let total = 0;
  let stopped = false;

  const skip = (reason: Reason) => { skipped[reason] = (skipped[reason] ?? 0) + 1; };
  function reach(limit: Limit, message: string, file?: string) {
    if (!hit.some((entry) => entry.limit === limit && entry.file === file)) {
      hit.push({ code: 'DETECT_LIMIT', limit, message, ...(file ? { file } : {}) });
    }
  }
  function stop(limit: Limit, message: string, file?: string) {
    reach(limit, message, file);
    stopped = true;
  }
  const late = () => Date.now() - started >= limits.maxMilliseconds &&
    (stop('maxMilliseconds', `The scan took longer than ${limits.maxMilliseconds} ms and stopped early.`), true);

  async function walk(directory: string, prefix: string, depth: number, inherited: readonly Rule[]): Promise<void> {
    let listing;
    try {
      listing = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || typeof error.code !== 'string') throw error;
      if (!['EACCES', 'EPERM', 'ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
      return skip('unreadable');
    }
    listing.sort((a, b) => order(a.name, b.name));
    let rules = inherited;
    if (listing.some((entry) => entry.name === '.gitignore' && entry.isFile())) {
      const file = prefix + '.gitignore';
      const ignore = await readPrefix(join(directory, '.gitignore'), maxIgnoreBytes);
      // Without all of its rules the folder can't be read safely.
      if (ignore?.truncated) {
        return stop('maxFileBytes', `${file} is larger than ${maxIgnoreBytes} bytes, so the scan stopped.`, file);
      }
      if (ignore) rules = [...inherited, ...parseIgnore(ignore.text, prefix.slice(0, -1))];
    }
    for (const entry of listing) {
      if (stopped || late()) return;
      if ((entries += 1) > limits.maxEntries) {
        return stop('maxEntries', `The tree holds more than ${limits.maxEntries} entries. The scan stopped early.`);
      }
      const path = prefix + entry.name;
      const reason = secretReason(entry.name);
      if (entry.isSymbolicLink()) skip('symlink');
      else if (entry.isDirectory()) {
        if (skippedFolders.has(entry.name)) skip('folder');
        else if (secretFolders.has(entry.name)) skip('secret');
        else if (isIgnored(rules, path, true)) skip('gitignored');
        else if (depth >= limits.maxDepth) {
          skip('depth');
          reach('maxDepth', `Folders more than ${limits.maxDepth} levels deep were not read.`);
        } else await walk(join(directory, entry.name), path + '/', depth + 1, rules);
      } else if (!entry.isFile()) skip('special');
      else if (envTemplates && readableTemplate.test(entry.name) && !isIgnored(rules, path, false)) {
        templates.add(path);
        files.push(path);
      } else if (reason) skip(reason);
      else if (isIgnored(rules, path, false)) skip('gitignored');
      else files.push(path);
    }
  }
  await walk(root, '', 0, []);

  const listed = new Set(files);
  const cache = new Map<string, Content | null>();
  async function read(path: string, prefixOnly = false): Promise<Content | null> {
    if (!listed.has(path) || stopped || late()) return null;
    const key = `${prefixOnly ? 'prefix' : 'whole'}:${path}`;
    if (cache.has(key)) return cache.get(key) ?? null;
    const content = await readPrefix(join(root, path), prefixOnly ? limits.maxPrefixBytes : limits.maxFileBytes);
    let result = null;
    if (!content) skip('unreadable');
    else if (content.truncated && !prefixOnly) {
      skip('too-large');
      reach('maxFileBytes', `${path} is larger than ${limits.maxFileBytes} bytes and was not read.`, path);
    } else if ((total += content.bytes) > limits.maxTotalBytes) {
      stop('maxTotalBytes', `More than ${limits.maxTotalBytes} bytes were read. The scan stopped early.`);
    } else {
      result = { path, text: templates.has(path) ? templateKeys(content.text) : content.text, truncated: content.truncated };
    }
    cache.set(key, result);
    return result;
  }

  return { files, skipped, hit, read, skip, reach, isTemplate: (path) => templates.has(path) };
}
