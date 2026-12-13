import { createHash, randomBytes } from 'node:crypto';
import { RunError } from '../../src/run/errors.ts';

const mismatch = () => new RunError('OWNERSHIP_MISMATCH', 'The exact ID or the ownership marks differ.');
const refused = (message) => new RunError('ENGINE_OPERATION', message, { refused: true });

/**
 * An in-memory container engine that keeps the runtime contract in src/run/providers.js. Tests
 * read `objects`, `mutations`, `calls` and `executions`, and set `identity`, `offline`,
 * `lostReply` and `beforeCreate` to stage a fault.
 */
export class FakeEngine {
  type = 'fake';
  identity = 'fake:engine-one';
  objects = new Map();
  mutations = [];
  calls = [];
  executions = [];
  offline = false;
  lostReply = false;
  beforeCreate = async () => {};
  #port = 20_000;

  capabilities() {
    return ['containers', 'networks', 'volumes', 'images', 'publish', 'exec', 'state', 'logs', 'find'];
  }

  async identify() {
    this.calls.push('identify');
    if (this.offline) throw Object.assign(new Error('Unavailable'), { code: 'ENGINE_UNAVAILABLE' });
    return this.identity;
  }

  async image(reference) {
    return { id: 'sha256:' + createHash('sha256').update(reference).digest('hex'), volumes: [] };
  }

  // The fake's intent is the request itself. It takes no engine options at all.
  async plan(requests) {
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

  async create(intent) {
    await this.beforeCreate();
    if (intent?.engine !== this.type || !['network', 'volume', 'workload'].includes(intent.kind) ||
        !/^workbench-run-[a-f0-9-]{73}$/.test(intent.name ?? '')) throw refused('The fake engine creates only what it planned.');
    const { kind, marks: labels, network, mounts } = intent;
    if (kind === 'workload' && network) {
      // A workload joins only objects named by exact ID. That rules out host networking and host paths.
      const joined = [['network', network.id], ...(mounts ?? []).map(({ volume }) => ['volume', volume])];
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

  async inspect(kind, id) {
    this.calls.push(['inspect', id]);
    const item = this.objects.get(id);
    return item?.kind === kind ? item : null;
  }

  async find(kind, marks) {
    this.calls.push(['find', kind]);
    if (this.offline) throw Object.assign(new Error('Unavailable'), { code: 'ENGINE_UNAVAILABLE' });
    return [...this.objects.values()].filter((item) => item.kind === kind &&
      Object.entries(marks).every(([key, value]) => item.labels?.[key] === value))
      .map(({ id, stamp, labels }) => ({ id, ...(stamp !== undefined && { stamp }), labels }));
  }

  #confirm(kind, id, expected) {
    const live = this.objects.get(id);
    if (live?.kind !== kind) return null;
    if (!expected || expected.id !== id || live.stamp !== expected.stamp ||
        !Object.entries(expected.labels ?? {}).every(([key, value]) => live.labels?.[key] === value)) throw mismatch();
    return live;
  }

  async start(id, expected) {
    const live = this.#confirm('container', id, expected);
    if (!live) throw mismatch();
    if (!live.running) {
      // Only the target and the protocol of a request are honoured. The address is always loopback.
      live.ports = (live.intent.endpoints ?? []).map(({ target, protocol }) =>
        ({ target, protocol, host: '127.0.0.1', port: this.#port++ }));
      Object.assign(live, { running: true, active: true });
      this.mutations.push(['start', id]);
    }
    return live.ports.map((port) => ({ ...port }));
  }

  async state(id, expected) {
    const live = this.#confirm('container', id, expected);
    return live && { running: Boolean(live.running), exitCode: 0 };
  }

  async exec(id, expected, argv) {
    if (!this.#confirm('container', id, expected)?.running) throw mismatch();
    this.executions.push([id, argv]);
    const [command, ...rest] = argv;
    if (command === 'echo') return { stdout: rest.join(' ') + '\n', stderr: '', code: 0 };
    return { stdout: '', stderr: '', code: command === 'true' ? 0 : 127 };
  }

  async logs(id, expected) {
    this.#confirm('container', id, expected);
    return '';
  }

  async remove(kind, id, expected) {
    if (!this.#confirm(kind, id, expected)) return;
    this.mutations.push(['remove', id]);
    this.objects.delete(id);
  }

  close() {}
}

export { withTripwires } from '../../src/conformance/tripwires.js';
