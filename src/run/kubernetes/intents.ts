export type Kind = 'network' | 'volume' | 'container';
export interface Reference { namespace: string; name: string; uid: string }
export type Marks = Record<string, string>;
interface Amounts { cpu?: string; memory?: string }
export interface Resources { requests?: Amounts; limits?: Amounts }
export interface Tuning { resources?: Resources & Amounts }
export interface Probe {
  exec: { command: string[] };
  periodSeconds?: number;
  timeoutSeconds?: number;
  failureThreshold?: number;
}
interface Metadata { name: string; annotations: Marks; labels: Marks }
interface Manifest<TKind extends string, TMetadata, TSpec> {
  apiVersion: 'v1';
  kind: TKind;
  metadata: TMetadata;
  spec: TSpec;
}
type Scoped = Metadata & { namespace: string };
interface Base { engine: 'kubernetes'; name: string }
interface Network extends Base {
  kind: 'network';
  namespace: Omit<Manifest<'Namespace', Metadata, never>, 'spec'>;
  policy: Policy;
}
interface Claim extends Base {
  kind: 'volume'; network: string;
  claim: Manifest<'PersistentVolumeClaim', Scoped, {
    accessModes: ['ReadWriteOnce']; resources: { requests: { storage: '1Gi' } };
  }>;
}
interface PodSpec {
  restartPolicy: string;
  automountServiceAccountToken: boolean;
  enableServiceLinks: boolean;
  terminationGracePeriodSeconds: number;
  schedulingGates: { name: string }[];
  securityContext: { seccompProfile: { type: string } };
  volumes: { name: string; persistentVolumeClaim: { claimName: string } }[];
}
interface Container {
  name: string; image: string; imagePullPolicy: 'Never';
  command?: string[]; args?: string[];
  env: { name: string; value: string }[];
  ports: { containerPort: number; protocol: 'TCP' }[];
  volumeMounts: { name: string; mountPath: string; readOnly: boolean }[];
  readinessProbe?: Probe;
  resources?: Resources;
  securityContext: { allowPrivilegeEscalation: boolean; privileged: boolean; capabilities: { drop: string[]; add: string[] } };
}
export interface Workload extends Base {
  kind: 'workload'; network: string; claims: string[];
  pod: Manifest<'Pod', Scoped, PodSpec>;
  container: Container;
  services: Manifest<'Service', { name: string; namespace: string; labels: Marks }, {
    clusterIP: string; publishNotReadyAddresses: boolean; selector: Marks;
  }>[];
  sealed: string[];
}
export type Intent = Network | Claim | Workload;
interface Peer { podSelector: object; namespaceSelector?: { matchLabels: Marks } }
export interface Policy {
  apiVersion: 'networking.k8s.io/v1'; kind: 'NetworkPolicy';
  metadata: { name: string; namespace: string; labels: Marks };
  spec: {
    podSelector: object; policyTypes: string[];
    ingress: { from: Peer[] }[];
    egress: { to: Peer[]; ports?: { protocol: string; port: number }[] }[];
  };
}
