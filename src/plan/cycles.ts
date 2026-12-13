import type { SourceLocation } from '../errors.ts';
import { fail } from './config.ts';

interface Link<T> { target: T; location?: SourceLocation | undefined }
type Edges<T> = (id: T) => Iterable<Link<T>>;

export function checkCycles<T>(nodes: Iterable<T>, edgesFor: Edges<T>, code: string, message: string): void {
  const finished = new Set<T>();
  for (const id of nodes) {
    if (finished.has(id)) continue;
    const active = new Set([id]);
    const stack = [{ id, iterator: edgesFor(id)[Symbol.iterator]() }];
    while (stack.length) {
      const frame = stack.at(-1);
      if (!frame) break;
      const next = frame.iterator.next();
      if (next.done) {
        stack.pop();
        active.delete(frame.id);
        finished.add(frame.id);
        continue;
      }
      const { target, location } = next.value;
      if (active.has(target)) fail(code, message, location);
      if (!finished.has(target)) {
        active.add(target);
        stack.push({ id: target, iterator: edgesFor(target)[Symbol.iterator]() });
      }
    }
  }
}
