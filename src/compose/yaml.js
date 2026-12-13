import { isAlias, isMap, isScalar, isSeq, LineCounter, parseDocument } from 'yaml';
import { DiscoveryError } from '../errors.ts';

export function decodeYaml(text, file, { redactErrors = false } = {}) {
  const lines = new LineCounter();
  const location = (offset) => {
    const { line, col } = lines.linePos(offset ?? 0);
    return { file, line, column: col };
  };
  let document;
  try {
    document = parseDocument(text, { lineCounter: lines, merge: false, uniqueKeys: true, prettyErrors: false });
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    throw new DiscoveryError('YAML_LIMIT', 'YAML nesting exceeds the parser limit.', location(0));
  }
  const issue = document.errors[0] ?? document.warnings[0];
  if (issue) {
    throw new DiscoveryError('INVALID_YAML', redactErrors ? 'Invalid YAML or JSON data.' : issue.message, location(issue.pos?.[0]));
  }
  if (document.directives.yaml.version !== '1.2') {
    throw new DiscoveryError('INVALID_YAML', 'Only YAML 1.2 is supported.', location(0));
  }

  let nodes = 0;
  let aliases = 0;
  const active = new Set();

  function mapping(node, depth, via) {
    const inherited = new Map();
    const declared = new Map();
    for (const { key, value } of node.items) {
      const at = location(key?.range?.[0]);
      if (!isScalar(key) || typeof key.value !== 'string' || key.tag) {
        throw new DiscoveryError('INVALID_YAML', 'Mapping keys must be plain string data.', at);
      }
      if (key.type === 'PLAIN' && key.value === '<<') {
        const source = decode(value, depth + 1, [...via, at], at);
        const maps = source.kind === 'sequence' ? source.items : [source];
        for (const map of maps) {
          if (map.kind !== 'mapping') {
            throw new DiscoveryError('INVALID_YAML', 'A merge source must be a mapping.', map.location);
          }
          for (const [name, entry] of map.entries) {
            if (!inherited.has(name)) inherited.set(name, entry);
          }
        }
      } else {
        declared.set(key.value, { ...decode(value, depth + 1, via, at), keyLocation: at });
      }
    }
    return new Map([...inherited, ...declared]);
  }

  function decode(node, depth, via, fallback) {
    const at = node?.range ? location(node.range[0]) : fallback;
    if (++nodes > 50_000 || depth > 48 || active.has(node)) {
      throw new DiscoveryError('YAML_LIMIT', 'YAML nesting, expansion, or alias recursion exceeds the limit.', at);
    }
    if (node?.tag) throw new DiscoveryError('INVALID_YAML', 'Explicit YAML tags are unsupported.', at);
    if (isAlias(node)) {
      if (++aliases > 256) throw new DiscoveryError('YAML_LIMIT', 'YAML alias expansion exceeds the limit.', at);
      const source = node.resolve(document);
      if (!source) throw new DiscoveryError('INVALID_YAML', 'YAML alias has no preceding anchor.', at);
      return decode(source, depth + 1, [...via, at], at);
    }
    if (node === null || isScalar(node)) {
      const value = node?.value ?? null;
      if (typeof value === 'number' && !Number.isFinite(value)) {
        throw new DiscoveryError('INVALID_YAML', 'Nonfinite numbers are unsupported.', at);
      }
      return { kind: 'scalar', value, location: at, via };
    }

    active.add(node);
    try {
      if (isMap(node)) return { kind: 'mapping', entries: mapping(node, depth, via), location: at, via };
      if (isSeq(node)) {
        const items = node.items.map((item) => decode(item, depth + 1, via, at));
        return { kind: 'sequence', items, location: at, via };
      }
      throw new DiscoveryError('INVALID_YAML', 'Unsupported YAML node.', at);
    } finally {
      active.delete(node);
    }
  }

  return decode(document.contents, 0, [], location(0));
}

/** Plain data for a decoded node tree. */
export function toData(node) {
  if (node.kind === 'mapping') return Object.fromEntries(Array.from(node.entries, ([key, value]) => [key, toData(value)]));
  if (node.kind === 'sequence') return node.items.map(toData);
  return node.value;
}
