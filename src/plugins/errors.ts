import { DiscoveryError, type SourceLocation } from '../errors.ts';

export interface PluginDetails {
  readonly plugin?: string;
  readonly location?: SourceLocation;
  readonly rpcCode?: number;
  readonly exitCode?: number | null;
  readonly signal?: NodeJS.Signals | null;
}
type PluginError = DiscoveryError & PluginDetails;
export function problem(code: string, message: string, details?: PluginDetails): PluginError {
  return Object.assign(new DiscoveryError(code, message), details);
}
export function fail(code: string, message: string, details?: PluginDetails): never {
  throw problem(code, message, details);
}
