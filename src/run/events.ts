import type { Data } from '../compose/yaml.ts';
import type { RunRecord } from './journal.ts';
export type EventType = typeof eventTypes[number];
export interface RunEvent {
  at: string; run: string; generation: string; type: EventType;
  readonly [field: string]: Data;
}
type Listener<T> = (event: T) => void | Promise<void>;
export interface Events<T> {
  publish(event: T): void;
  subscribe(listener: Listener<T>): () => void;
}
export type Emit = <T extends object>(type: EventType, fields?: T) => void;
export const eventTypes = ['status', 'probe', 'build', 'check', 'job', 'seed'] as const;

// Keeps an event small whatever a caller passes: short strings, numbers, booleans and shallow lists.
function bounded(value: unknown, depth = 0): Data | undefined {
  if (typeof value === 'string') return value.slice(0, 128);
  if (value === null || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return value;
  if (depth >= 3 || typeof value !== 'object') return undefined;
  if (Array.isArray(value)) return value.slice(0, 64).map((item) => bounded(item, depth + 1) ?? null);
  const result: [string, Data][] = [];
  const fields: [string, unknown][] = Object.entries(value);
  for (const [key, part] of fields.slice(0, 16)) {
    const item = bounded(part, depth + 1);
    if (item !== undefined) result.push([key.slice(0, 64), item]);
  }
  return Object.fromEntries(result);
}

export function createEvents<T = RunEvent>(): Events<T> {
  const listeners = new Set<Listener<T>>();
  return {
    publish(event: T): void {
      for (const listener of [...listeners]) {
        // An observer never decides whether a run continues.
        try {
          Promise.resolve(listener(event)).catch(() => {});
        } catch {}
      }
    },
    subscribe(listener: Listener<T>): () => void {
      const entry = (event: T) => listener(event);
      listeners.add(entry);
      return () => { listeners.delete(entry); };
    },
  };
}

// Stamps events for one run. Fields are chosen by the caller and must never carry environment values,
// arguments, URLs, passwords or response bodies.
export function runEmitter(events: Events<RunEvent>, { id, generation }: Pick<RunRecord, 'id' | 'generation'>,
  clock: () => number = Date.now): Emit {
  return (type, fields) => {
    try {
      if (!eventTypes.includes(type)) return;
      const stamp = { at: new Date(clock()).toISOString(), run: id, generation, type };
      const data = bounded(fields ?? {});
      events.publish({ ...stamp, ...(data && typeof data === 'object' && !Array.isArray(data) ? data : {}), ...stamp });
    } catch {}
  };
}
