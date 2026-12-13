import type { ResourceRequest, Expected } from '../providers.js';
import type { Distribution } from './images.ts';
import type { Kind, Intent, Marks } from './intents.ts';
import type { Command, Pin } from './kubectl.ts';

export interface Cluster {
  server: string;
  context: string | undefined;
  distribution: Distribution;
  networkPolicy: string;
}
interface Created { id: string }
interface Located extends Created { labels: Marks }
export interface Observation extends Located {
  running?: boolean;
  active?: boolean;
  gated?: boolean;
  phase?: string | undefined;
  waiting?: string | undefined;
  image?: string | undefined;
  exitCode?: number;
  ready?: boolean | undefined;
}
interface Image extends Created { volumes: string[] }
interface State { running: boolean; exitCode: number; health: string | undefined }
interface Attempt { timeoutMs?: number; signal?: AbortSignal }
interface Result { code: number; stdout: string; stderr: string }
interface Forward { target: number; port: number }
export interface Kubernetes {
  type: 'kubernetes';
  close(): void;
  describe(): Promise<Cluster>;
  pin(): Promise<Pin>;
  identify(): Promise<string>;
  image(reference: string): Promise<Image>;
  plan(requests: ResourceRequest[]): Promise<Intent[]>;
  create(intent: Intent): Promise<Created>;
  inspect(kind: Kind, id: string): Promise<Observation | null>;
  find(kind: Kind, labels: Marks): Promise<Located[]>;
  start(id: string, expected: Expected): Promise<never[]>;
  state(id: string, expected: Expected): Promise<State | null>;
  exec(id: string, expected: Expected, argv: string[], options?: Attempt): Promise<Result>;
  logs(id: string, expected: Expected): Promise<string>;
  forward(id: string, expected: Expected, ports: Forward): Promise<Command>;
  remove(kind: Kind, id: string, expected: Expected): Promise<void>;
}
