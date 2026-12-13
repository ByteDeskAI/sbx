import type { RuntimeOptions } from '../../src/conformance/runtime-contracts.ts';
export { capabilityMethods } from '../../src/conformance/runtime.ts';
import { runtimeChecks } from '../../src/conformance/runtime.ts';
import { register } from './register.ts';

/** Registers the runtime port's conformance tests with `node:test`. The checks live in src/conformance/runtime.ts. */
export const runtimeConformance = (name: string, options: RuntimeOptions): void => register(runtimeChecks(name, options));
