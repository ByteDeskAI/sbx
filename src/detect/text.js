import { decodeYaml } from '../compose/yaml.js';
import { DiscoveryError } from '../errors.ts';

export const invalidFile = (file, line, message) =>
  new DiscoveryError('DETECT_INVALID_FILE', message, { file: file.path, line, column: 1 });

export const lineAt = (text, index) => text.slice(0, Math.max(index, 0)).split('\n').length;

/** Numbered, trimmed lines without blanks. */
export const lines = (text) => text.split('\n')
  .map((raw, index) => ({ text: raw.replace(/\r$/, '').trim(), line: index + 1 })).filter((entry) => entry.text);

export const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
export const dirname = (path) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '.');
export const basename = (path) => path.slice(path.lastIndexOf('/') + 1);

// Blanks out comments and trailing commas, keeping every character position, so a JSON error or a
// key search still points at the right line.
function plainJson(text) {
  const out = text.split('');
  let comma = -1;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (char === '"') {
      for (i += 1; i < text.length && text[i] !== '"'; i += 1) if (text[i] === '\\') i += 1;
      comma = -1;
    } else if (char === '/' && (text[i + 1] === '/' || text[i + 1] === '*')) {
      const block = text[i + 1] === '*';
      const close = block ? text.indexOf('*/', i + 2) : text.indexOf('\n', i);
      const end = close === -1 ? text.length : close + (block ? 2 : 0);
      for (; i < end; i += 1) if (out[i] !== '\n') out[i] = ' ';
      i -= 1;
    } else if (char === ',') {
      comma = i;
    } else if ((char === '}' || char === ']') && comma !== -1) {
      out[comma] = ' ';
      comma = -1;
    } else if (!/\s/.test(char)) {
      comma = -1;
    }
  }
  return out.join('');
}

/** Parses JSON, or JSON with comments, and reports the line of a syntax error without quoting the file. */
export function parseJson(file, { comments = false } = {}) {
  const text = comments ? plainJson(file.text) : file.text;
  try {
    return JSON.parse(text);
  } catch (error) {
    const line = /line (\d+)/.exec(error.message)?.[1];
    const position = /position (\d+)/.exec(error.message)?.[1];
    throw invalidFile(file, line ? Number(line) : position ? lineAt(text, Number(position)) : 1, 'The file is not valid JSON.');
  }
}

/** The line of `"key":` at or after the first of `within`, which names the enclosing keys in order. */
export function keyLine(text, key, ...within) {
  let from = 0;
  for (const name of [...within, key]) {
    const found = new RegExp(`"${name.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}"\\s*:`, 'g');
    found.lastIndex = from;
    const match = found.exec(text);
    if (!match) return 1;
    from = name === key ? match.index : found.lastIndex;
  }
  return lineAt(text, from);
}

function tomlString(text, file, line) {
  const quote = text[0];
  const end = text.indexOf(quote, 1);
  if ((quote !== '"' && quote !== "'") || end === -1) throw invalidFile(file, line, 'Expected a quoted string.');
  return text.slice(1, end);
}

// The quoted strings on one line of an array. Items of another type are left out.
const tomlItems = (text, file, line) => text.replace(/\]$/, '').split(/,(?=\s*["']|\s*$)/).map((part) => part.trim())
  .filter((part) => part[0] === '"' || part[0] === "'").map((part) => ({ value: tomlString(part, file, line), line }));

const uncomment = (text) => text.replace(/^((?:[^"'#]|"[^"]*"|'[^']*')*)#.*$/, '$1').trim();

/**
 * Reads the part of TOML that manifests use: `[table]` headers, `key = "string"` and arrays of
 * strings. Other values are kept as raw text. Returns rows of { table, key, value, line }.
 */
export function parseToml(file) {
  const rows = [];
  let table = '';
  let open = null;
  for (const [index, raw] of file.text.split('\n').entries()) {
    const line = index + 1;
    const text = uncomment(raw.replace(/\r$/, ''));
    if (!text) continue;
    if (open) {
      open.value.push(...tomlItems(text, file, line));
      if (text.endsWith(']')) open = null;
      continue;
    }
    const header = /^\[\[?\s*([^\]]+?)\s*\]\]?$/.exec(text);
    if (header) {
      table = header[1].replace(/["']/g, '');
      rows.push({ table, line });
      continue;
    }
    const pair = /^("[^"]+"|'[^']+'|[A-Za-z0-9_.-]+)\s*=\s*(.*)$/.exec(text);
    if (!pair) throw invalidFile(file, line, 'Expected a table header or a key = value line.');
    const key = pair[1].replace(/^["']|["']$/g, '');
    const rest = pair[2];
    if (rest.startsWith('[')) {
      const row = { table, key, value: [], line };
      rows.push(row);
      row.value.push(...tomlItems(rest.slice(1), file, line));
      if (!rest.endsWith(']')) open = row;
    } else if (rest.startsWith('"""') || rest.startsWith("'''")) {
      rows.push({ table, key, value: undefined, line }); // Multi-line text is never needed here.
      if (rest.indexOf(rest.slice(0, 3), 3) === -1) throw invalidFile(file, line, 'Multi-line strings are unsupported.');
    } else if (rest[0] === '"' || rest[0] === "'") {
      rows.push({ table, key, value: tomlString(rest, file, line), line });
    } else {
      if (!rest) throw invalidFile(file, line, 'A key needs a value.');
      rows.push({ table, key, value: undefined, raw: rest, line });
    }
  }
  if (open) throw invalidFile(file, open.line, 'An array is never closed.');
  return rows;
}

/**
 * Runs `read` on each file. A file that can't be read becomes a located warning and gives no
 * facts, and the other files still count.
 */
export async function eachFile(files, warn, read) {
  const facts = [];
  for (const file of files) {
    try {
      facts.push(...await read(file));
    } catch (error) {
      const known = error instanceof DiscoveryError;
      warn({
        code: known ? error.code : 'DETECT_INVALID_FILE',
        message: known ? error.message : 'The file does not have the expected shape.',
        file: file.path, line: (known && error.location?.line) || 1,
      });
    }
  }
  return facts;
}

/**
 * The workload a folder's own files describe. The root, or the app chosen with --app, is `web`.
 * With an app chosen, no other folder describes a workload.
 */
export function workloadId(folder, app) {
  if (folder === (app ?? '.')) return 'web';
  return app ? undefined : folder.replace(/[^\w.-]+/g, '-');
}

/** The ID of a job that belongs to a workload: `migrate` for `web`, `api-migrate` for `api`. */
export const jobId = (workload, name) => (workload === 'web' ? name : `${workload}-${name}`);

/** The folder that holds `marker`, the last part of a path: `apps/shop` for `apps/shop/prisma/schema.prisma`. */
export function folderAbove(path, marker) {
  const index = `/${path}`.lastIndexOf(`/${marker}`);
  return index <= 0 ? '.' : path.slice(0, index - 1);
}

// Decoded YAML nodes, read without trusting their shape.
export const yamlMap = (node) => (node?.kind === 'mapping' ? node.entries : new Map());
export const yamlList = (node) => (node?.kind === 'sequence' ? node.items : []);
export const yamlScalar = (node) => (node?.kind === 'scalar' && node.value !== null ? node.value : undefined);

/** Decodes each document of a YAML stream. A document keeps its line numbers in the file. */
export function yamlDocuments(file) {
  const documents = [];
  let start = 0;
  const rows = file.text.split('\n');
  for (const [index, row] of [...rows, '---'].entries()) {
    if (!/^---(?:\s|$)/.test(row)) continue;
    const body = rows.slice(start, index).join('\n');
    if (body.replace(/^\s*#.*$/gm, '').trim()) {
      documents.push(decodeYaml('\n'.repeat(start) + body, file.path, { redactErrors: true }));
    }
    start = index + 1;
  }
  return documents;
}
