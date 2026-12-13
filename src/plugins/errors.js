import { DiscoveryError } from '../errors.ts';

// Every plug-in failure carries a PLUGIN_ code. Details such as the plug-in name ride on the error.
export const problem = (code, message, details) => Object.assign(new DiscoveryError(code, message), details);

export function fail(code, message, details) {
  throw problem(code, message, details);
}
