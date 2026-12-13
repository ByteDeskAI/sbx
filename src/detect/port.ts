import type { Content, Warn } from './text.ts';
import type { Draft, Tier } from './facts.ts';

export interface Service {
  service: string;
  version: string | undefined;
  image: string;
  recipe: boolean;
}
export type Lookup = (image: string) => Service | undefined;
export interface Input {
  files: Content[];
  present: string[];
  app: string | undefined;
  serviceOf: Lookup;
  warn: Warn;
}
export interface Contribution extends Draft { tier?: Tier }
export interface Detector {
  readonly type: string;
  readonly tiers: readonly Tier[];
  readonly scope?: 'app';
  readonly files: readonly string[];
  readonly templates?: boolean;
  readonly prefix?: boolean;
  readonly present?: readonly string[];
  detect(input: Input): Contribution[] | Promise<Contribution[]>;
}
