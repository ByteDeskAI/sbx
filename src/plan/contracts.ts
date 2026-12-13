import type { Workload as ComposeRow } from '../compose/reader.ts';
import type { SourceLocation } from '../errors.ts';
import type { Inventory } from '../sources/index.ts';
import type { Tree } from '../tree.ts';
import type { Build, Endpoint, Mounts, Output, Probe, Scalar, Service } from './overlay.ts';
import type { ProfileSpec, Provenance } from './expand.ts';

export type Locate = (...keys: (string | number)[]) => SourceLocation;
export type Origin = 'compose' | 'overlay' | 'job';
export type Edge = ComposeRow['dependencies'][number] & { effectiveTarget?: string };
export type Variable = Omit<ComposeRow['environment'][number], 'origin'> & {
  origin: ComposeRow['environment'][number]['origin'] | { kind: 'detected' };
};
type SourceMount = (Mounts[number] & { kind: 'volume'; location: SourceLocation }) |
  (ComposeRow['storage'][number] & { lifecycle?: 'persistent' | 'run' });
export interface SourceRow extends Omit<ComposeRow, 'role' | 'environment' | 'build' | 'health' | 'storage'> {
  role: 'long-running' | 'job';
  environment: Variable[];
  build?: Build;
  health?: Probe | NonNullable<ComposeRow['health']>;
  storage: SourceMount[];
  cwd?: string;
}
export interface PlanInventory {
  version: 1;
  tree: Tree;
  source: Inventory['source'] | { kind: 'detected'; path?: string };
  workloads: SourceRow[];
  storage: Inventory['storage'];
}
interface ProfileFields {
  sourceProfiles: string[];
  include: string[];
  omit: string[];
  routes?: Record<string, string>;
  inputs?: Record<string, Scalar>;
}
export type Profile = ProfileFields & (
  { positive?: false; name?: string } |
  (ProfileSpec & { positive: true; activeIds: Set<string> | null; provenance: Map<string, Provenance> | null })
);
export interface Profiles { selected: Profile; profiles: Map<string | null, Profile> }
type Target = Extract<ComposeRow['ports'][number], { target: unknown }>['target'];
interface Publication {
  target: Target; protocol: string; bind: string; published: 'auto'; location: SourceLocation;
  name?: string | undefined; appProtocol?: string | undefined;
}
type Binding = Omit<Mounts[number], 'lifecycle'> & { kind: 'volume'; location: SourceLocation } &
  ({ lifetime: 'run' } | { lifetime: 'persistent'; noCopy: true });
export interface Classification {
  id: string;
  role: SourceRow['role'];
  run: Service['run'] | 'seed';
  location: SourceLocation;
  rule: { priority: 'exact' | 'default'; name?: string; location: SourceLocation } | undefined;
  dependencies: Edge[];
  ports: Publication[];
  storage: Binding[];
  environment: never[];
  replaced: {field: string; location: SourceLocation}[];
  reason: string | undefined;
  replacement: string | undefined;
  locations: (field: string, ...keys: (string | number)[]) => SourceLocation;
  origin: Origin;
  outputs?: Record<string, Output>;
  argvForm?: 'compose' | 'argv';
  argv?: SourceRow['command'];
  entrypoint?: SourceRow['entrypoint'];
  probe?: SourceRow['health'];
  endpoint?: Endpoint;
  cwd?: string;
  watch?: string[];
  image?: string;
  imageSource?: {source: string};
  build?: Build | {context: string; dockerfile: string | undefined};
  mount?: { kind: 'tree'; path: string; target: string; readOnly: true; location: SourceLocation };
}
