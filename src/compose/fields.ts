import type { YamlNode as Node } from './yaml.ts';
import { DiscoveryError } from '../errors.ts';

export function invalid(node: Node | undefined, message: string, code = 'INVALID_COMPOSE'): never {
  throw new DiscoveryError(code, message, node?.keyLocation ?? node?.location);
}

export function fields(node: Node | undefined, label: string, allowed?: readonly string[], extensions = false): ReadonlyMap<string, Node> {
  if (node?.kind !== 'mapping') invalid(node, `${label} must be a mapping.`);
  if (allowed) {
    for (const [key, value] of node.entries) {
      if (!allowed.includes(key) && !(extensions && key.startsWith('x-'))) {
        invalid(value, `Unsupported ${label} field ${JSON.stringify(key)}.`, 'UNSUPPORTED_COMPOSE');
      }
    }
  }
  return node.entries;
}

export function items(node: Node | undefined, label: string): readonly Node[] {
  if (!node) return [];
  if (node.kind !== 'sequence') invalid(node, `${label} must be a list.`);
  return node.items;
}

export function isExpression(value: unknown): boolean {
  return typeof value === 'string' && /\$(?:\{|[a-zA-Z_])/.test(value.replaceAll('$$', ''));
}

export function string(node: Node | undefined, label: string): string {
  if (node?.kind !== 'scalar' || typeof node.value !== 'string' || node.value.includes('\0')) {
    invalid(node, `${label} must be a string.`);
  }
  return node.value;
}

export function boolean(node: Node | undefined, label: string, fallback = false): string | boolean {
  if (!node) return fallback;
  if (node?.kind !== 'scalar' || (typeof node.value !== 'boolean' && !(typeof node.value === 'string' && isExpression(node.value)))) invalid(node, `${label} must be a boolean.`);
  return node.value;
}

export function stringChoices(node: Node | undefined, label: string, choices: readonly string[]): string {
  const value = string(node, label);
  if (!choices.includes(value) && !isExpression(value)) invalid(node, `Unsupported ${label}.`);
  return value;
}

export function command(node: Node | undefined, label: string): string | string[] | null {
  if (!node) invalid(node, 'Missing command.');
  if (node.kind === 'sequence') return node.items.map((arg) => string(arg, label));
  return node.kind === 'scalar' && node.value === null ? null : string(node, label);
}
