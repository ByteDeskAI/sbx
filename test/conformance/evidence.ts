import { evidenceChecks } from '../../src/conformance/evidence.ts';
import { register } from './register.ts';

/** Registers the evidence port's conformance tests with `node:test`. The checks live in src/conformance/evidence.ts. */
export const evidenceConformance = (name: string, options: Parameters<typeof evidenceChecks>[1]): void => register(evidenceChecks(name, options));
