export interface Report { readonly version: number }
export type CommandResult = Report | undefined;

function versioned(value: unknown): value is Report {
  return !!value && typeof value === 'object' && 'version' in value && value.version === 1;
}

// Streaming actions have no final report. Other v1 producers must return a versioned object.
export function reportValue(value: unknown): Report {
  if (!versioned(value)) {
    throw new TypeError('Expected a version 1 command report.');
  }
  return value;
}

type Section = 'prerequisites' | 'results' | 'checks' | 'decisions' | 'issues' | 'hit';
export function rows(value: unknown, section: Section): readonly unknown[] {
  if (!value || typeof value !== 'object' || !Object.hasOwn(value, section)) return [];
  const field: unknown = Reflect.get(value, section);
  return Array.isArray(field) ? field : [];
}

export function hasStatus(value: unknown, status: string): boolean {
  return !!value && typeof value === 'object' && 'status' in value && value.status === status;
}
