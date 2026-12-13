import type { Detector, Contribution } from '../port.ts';
import type { Content, Warn } from '../text.ts';
import { fact } from '../facts.ts';
import { plainVersion } from '../hints.ts';
import { basename, eachFile, invalidFile, lines, parseToml } from '../text.ts';

// The names version managers use for a runtime.
const tools: Record<string, string> = {
  node: 'node', nodejs: 'node', python: 'python', ruby: 'ruby', go: 'go', golang: 'go', java: 'java', rust: 'rust', bun: 'bun',
  deno: 'deno', php: 'php', dotnet: 'dotnet', 'dotnet-core': 'dotnet', elixir: 'elixir', erlang: 'erlang',
};
const toolOf = (name?: string) => (name && Object.hasOwn(tools, name) ? tools[name] : undefined);

// One word, such as `20.11.0`, `v20`, `lts/iron` or `temurin-21.0.2+13`.
const word = /^[\w.+/*-]{1,64}$/;

// A version, with the vendor or runtime name some tools put in front. An alias such as `lts/iron`
// or `stable` names no version, so the runtime is then reported without one.
const versionOf = (text = '') => plainVersion(text) ?? plainVersion(/^[a-z][a-z-]*?-?(\d+(?:\.\d+){0,3})(?:[+_].*)?$/i.exec(text)?.[1]);

const runtime = (name: string, version: string | undefined, file: Content, line: number, quote?: string) => fact('runtime-version', { runtime: name, version }, file, line, quote);

// A file that holds one version on its first line.
const single = (name: string, read = versionOf) => (file: Content) => {
  const first = lines(file.text).find(({ text }) => !text.startsWith('#'));
  if (!first || !word.test(first.text)) throw invalidFile(file, first?.line ?? 1, 'Expected a version.');
  return [runtime(name, read(first.text), file, first.line, first.text)];
};

function toolVersions(file: Content, warn: Warn) {
  const facts: Contribution[] = [];
  for (const { text, line } of lines(file.text)) {
    const [name, version] = (text.split('#')[0] ?? '').trim().split(/\s+/);
    if (!name) continue;
    const tool = toolOf(name);
    if (!version || !word.test(version)) {
      warn({ code: 'DETECT_INVALID_FILE', message: 'Expected a "tool version" line.', file: file.path, line });
    } else if (tool) facts.push(runtime(tool, versionOf(version), file, line, `${name} ${version}`));
  }
  return facts;
}

// `node = "20"`, `python = ["3.12", "3.11"]`, `go = { version = "1.22" }` or a `[tools.node]` table.
function mise(file: Content) {
  const facts: Contribution[] = [];
  for (const { table, key, value, raw, line } of parseToml(file)) {
    const [, nested] = /^tools\.([\w-]+)$/.exec(table) ?? [];
    const name = toolOf(table === 'tools' ? key : nested && key === 'version' ? nested : undefined);
    if (!name) continue;
    const written = Array.isArray(value) ? value[0]?.value : value ?? /version\s*=\s*["']([^"']+)["']/.exec(raw ?? '')?.[1] ?? raw;
    const version = word.test(written ?? '') ? written : undefined;
    facts.push(runtime(name, versionOf(version ?? ''), file, line, version && `${nested ?? key} ${version}`));
  }
  return facts;
}

// Either one line, such as `1.78.0` or `stable`, or TOML with a `[toolchain]` table.
function rustToolchain(file: Content) {
  if (!/^\s*\[/m.test(file.text)) return single('rust', plainVersion)(file);
  const channel = parseToml(file).find(({ table, key }) => table === 'toolchain' && key === 'channel');
  if (typeof channel?.value !== 'string' || !word.test(channel.value)) throw invalidFile(file, channel?.line ?? 1, 'Expected a channel.');
  return [runtime('rust', plainVersion(channel.value), file, channel.line, `channel = "${channel.value}"`)];
}

// The manifest detector reads the `go` line. A `toolchain` line counts only when that one is missing.
function goMod(file: Content) {
  const rows = lines(file.text);
  const toolchain = rows.find(({ text }) => /^toolchain\s+go\d/.test(text));
  if (!toolchain || rows.some(({ text }) => /^go\s+\d/.test(text))) return [];
  return [runtime('go', versionOf(toolchain.text.split(/\s+/)[1]), file, toolchain.line, toolchain.text)];
}

const readers: Record<string, typeof toolVersions> = {
  '.nvmrc': single('node'), '.node-version': single('node'), '.python-version': single('python'), '.ruby-version': single('ruby'),
  '.go-version': single('go'), '.java-version': single('java'), '.tool-versions': toolVersions, 'mise.toml': mise,
  '.mise.toml': mise, 'rust-toolchain': rustToolchain, 'rust-toolchain.toml': rustToolchain, 'go.mod': goMod,
};

// A version file is a setting: it says which runtime version the repo wants.
export const runtimeVersionsDetector: Detector = {
  type: 'runtime-versions',
  tiers: ['configured'],
  scope: 'app',
  files: Object.keys(readers),
  detect: ({ files, warn }) => eachFile(files, warn, (file) => readers[basename(file.path)]?.(file, warn) ?? []),
};
