import type { Created, Kind, Labels, Owned, Publication, Request, Tracked } from '../../src/conformance/runtime-contracts.ts';
import { createHash, randomBytes } from 'node:crypto';
import { RunError } from '../../src/run/errors.ts';

interface FakeRequest extends Request { mounts?: { volume: string }[] }
interface FakeIntent extends FakeRequest { engine: string; sealed: string[] }
interface Item extends Tracked {
  intent: FakeIntent;
  name: string;
  running?: boolean;
  active?: boolean;
  ports?: Publication[];
}
interface Image extends Created { volumes: string[] }
interface State { running: boolean; exitCode: number }
interface Output { stdout: string; stderr: string; code: number }
const mismatch = () => new RunError('OWNERSHIP_MISMATCH', 'The exact ID or the ownership marks differ.');
const refused = (message: string) => Object.assign(new RunError('ENGINE_OPERATION', message), { refused: true });

/**
 * An in-memory container engine that keeps the runtime contract in src/run/providers.ts. Tests
 * read `objects`, `mutations`, `calls` and `executions`, and set `identity`, `offline`,
 * `lostReply` and `beforeCreate` to stage a fault.
 */
export class FakeEngine {
  type = 'fake';
  identity = 'fake:engine-one';
  objects = new Map<string, Item>();
  mutations: [string, string][] = [];
  calls: (string | [string, string])[] = [];
  executions: [string, string[]][] = [];
  offline = false;
  lostReply = false;
  beforeCreate = async () => {};
  #port = 20_000;

  capabilities(): string[] {
    return ['containers', 'networks', 'volumes', 'images', 'publish', 'exec', 'state', 'logs', 'find'];
  }

  async identify(): Promise<string> {
    this.calls.push('identify');
    if (this.offline) throw Object.assign(new Error('Unavailable'), { code: 'ENGINE_UNAVAILABLE' });
    return this.identity;
  }

  async image(reference: string): Promise<Image> {
    return { id: 'sha256:' + createHash('sha256').update(reference).digest('hex'), volumes: [] };
  }

  // The fake's intent is the request itself. It takes no engine options at all.
  async plan(requests: FakeRequest[]): Promise<FakeIntent[]> {
    return requests.map(({ engineOptions, ...request }) => {
      if (engineOptions !== undefined && Object.keys(engineOptions).length) {
        throw new RunError('ENGINE_OPTIONS', 'The fake engine takes no engine options.');
      }
      if ((request.endpoints ?? []).some(({ host }) => host !== '127.0.0.1')) {
        throw new RunError('ENGINE_REQUEST', 'An endpoint is published on 127.0.0.1 only.');
      }
      return { engine: this.type, ...structuredClone(request), sealed: ['argv', 'entrypoint', 'env', 'health'] };
    });
  }

  async create(intent: FakeIntent): Promise<Created> {
    await this.beforeCreate();
    if (intent?.engine !== this.type || (intent.kind !== 'network' && intent.kind !== 'volume' && intent.kind !== 'workload') ||
        !/^workbench-run-[a-f0-9-]{73}$/.test(intent.name ?? '')) throw refused('The fake engine creates only what it planned.');
    const { kind, marks: labels, network, mounts } = intent;
    if (kind === 'workload' && network) {
      // A workload joins only objects named by exact ID. That rules out host networking and host paths.
      const joined: [string, string][] = [['network', network.id], ...(mounts ?? []).map<[string, string]>(({ volume }) => ['volume', volume])];
      if (joined.some(([wanted, id]) => this.objects.get(id)?.kind !== wanted)) {
        throw refused('A workload can join only a network and volumes named by exact ID.');
      }
    }
    const id = randomBytes(32).toString('hex');
    // Every object shares one display name, so only an exact ID can tell two of them apart.
    this.objects.set(id, { kind: kind === 'workload' ? 'container' : kind, id, labels, name: 'identical-display-name', intent });
    this.mutations.push(['create', id]);
    if (this.lostReply) throw new Error('Lost create reply');
    return { id };
  }

  async inspect(kind: Kind, id: string): Promise<Item | null> {
    this.calls.push(['inspect', id]);
    const item = this.objects.get(id);
    return item?.kind === kind ? item : null;
  }

  async find(kind: Kind, marks: Labels): Promise<Owned[]> {
    this.calls.push(['find', kind]);
    if (this.offline) throw Object.assign(new Error('Unavailable'), { code: 'ENGINE_UNAVAILABLE' });
    return [...this.objects.values()].filter((item) => item.kind === kind &&
      Object.entries(marks).every(([key, value]) => item.labels?.[key] === value))
      .map(({ id, stamp, labels }) => ({ id, ...(stamp !== undefined && { stamp }), labels }));
  }

  #confirm(kind: Kind, id: string, expected: Owned): Item | null {
    const live = this.objects.get(id);
    if (live?.kind !== kind) return null;
    if (!expected || expected.id !== id || live.stamp !== expected.stamp ||
        !Object.entries(expected.labels ?? {}).every(([key, value]) => live.labels?.[key] === value)) throw mismatch();
    return live;
  }

  async start(id: string, expected: Owned): Promise<Publication[]> {
    const live = this.#confirm('container', id, expected);
    if (!live) throw mismatch();
    if (!live.running) {
      // Only the target and the protocol of a request are honoured. The address is always loopback.
      live.ports = (live.intent.endpoints ?? []).map(({ target, protocol }) =>
        ({ target, protocol, host: '127.0.0.1', port: this.#port++ }));
      Object.assign(live, { running: true, active: true });
      this.mutations.push(['start', id]);
    }
    if (!live.ports) throw mismatch();
    return live.ports.map((port) => ({ ...port }));
  }

  async state(id: string, expected: Owned): Promise<State | null> {
    const live = this.#confirm('container', id, expected);
    return live && { running: Boolean(live.running), exitCode: 0 };
  }

  async exec(id: string, expected: Owned, argv: string[]): Promise<Output> {
    if (!this.#confirm('container', id, expected)?.running) throw mismatch();
    this.executions.push([id, argv]);
    const [command, ...rest] = argv;
    if (command === 'echo') return { stdout: rest.join(' ') + '\n', stderr: '', code: 0 };
    return { stdout: '', stderr: '', code: command === 'true' ? 0 : 127 };
  }

  async logs(id: string, expected: Owned): Promise<string> {
    this.#confirm('container', id, expected);
    return '';
  }

  async remove(kind: Kind, id: string, expected: Owned): Promise<void> {
    if (!this.#confirm(kind, id, expected)) return;
    this.mutations.push(['remove', id]);
    this.objects.delete(id);
  }

  close(): void {}
}

export { withTripwires } from '../../src/conformance/tripwires.ts';
