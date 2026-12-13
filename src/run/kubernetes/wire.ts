// Read only the parts of a kubectl response needed by this operation. Keep the original
// pod intact so updates preserve the server's resourceVersion and defaulted fields.
export function field(value: unknown, ...keys: string[]): unknown {
  for (const key of keys) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) return undefined;
    value = Reflect.get(value, key);
  }
  return value;
}

export function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function text(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}
