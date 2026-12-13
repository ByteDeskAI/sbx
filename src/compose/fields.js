import { DiscoveryError } from '../errors.ts';

export function invalid(node, message, code = 'INVALID_COMPOSE') {
  throw new DiscoveryError(code, message, node.keyLocation ?? node.location);
}

export function fields(node, label, allowed, extensions = false) {
  if (node.kind !== 'mapping') invalid(node, `${label} must be a mapping.`);
  if (allowed) {
    for (const [key, value] of node.entries) {
      if (!allowed.includes(key) && !(extensions && key.startsWith('x-'))) {
        invalid(value, `Unsupported ${label} field ${JSON.stringify(key)}.`, 'UNSUPPORTED_COMPOSE');
      }
    }
  }
  return node.entries;
}

export function items(node, label) {
  if (!node) return [];
  if (node.kind !== 'sequence') invalid(node, `${label} must be a list.`);
  return node.items;
}

export function isExpression(value) {
  return typeof value === 'string' && /\$(?:\{|[a-zA-Z_])/.test(value.replaceAll('$$', ''));
}

export function string(node, label) {
  if (node.kind !== 'scalar' || typeof node.value !== 'string' || node.value.includes('\0')) {
    invalid(node, `${label} must be a string.`);
  }
  return node.value;
}

export function boolean(node, label, fallback) {
  if (!node) return fallback;
  if (typeof node.value !== 'boolean' && !isExpression(node.value)) invalid(node, `${label} must be a boolean.`);
  return node.value;
}

export function stringChoices(node, label, choices) {
  const value = string(node, label);
  if (!choices.includes(value) && !isExpression(value)) invalid(node, `Unsupported ${label}.`);
  return value;
}

export function command(node, label) {
  if (node.kind === 'sequence') return node.items.map((arg) => string(arg, label));
  return node.value === null ? null : string(node, label);
}
