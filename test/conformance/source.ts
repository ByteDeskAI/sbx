import { sourceChecks } from '../../src/conformance/source.ts';
import { register } from './register.ts';

/** Registers the source reader port's conformance tests with `node:test`. The checks live in src/conformance/source.ts. */
export const sourceConformance = (name: string, options: Parameters<typeof sourceChecks>[1]): void => register(sourceChecks(name, options));
