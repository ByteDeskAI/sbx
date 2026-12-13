import { evidenceChecks } from '../../src/conformance/evidence.js';
import { register } from './register.ts';

/** Registers the evidence port's conformance tests with `node:test`. The checks live in src/conformance/evidence.js. */
export const evidenceConformance = (name, options) => register(evidenceChecks(name, options));
