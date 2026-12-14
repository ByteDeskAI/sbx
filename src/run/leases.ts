import type { Plan } from '../plan/contracts.ts';
import type { CreationEngine, Run } from './controller.ts';
import type { RunRecord, RunStore } from './journal.ts';
import { RunError } from './errors.ts';
import { supports } from './providers.js';
import { acquireVolume, verifyVolume, volumeIntent, volumeKey, type VolumeRecord } from './volume-registry.ts';

interface Leases extends Pick<Run, 'attachVolume'> {
  names(): Iterable<string>;
  verify(volume: string): Promise<boolean>;
  authorize(logical: string, volume: string, target: string, readOnly?: boolean, noCopy?: boolean): void;
}

export function coordinateLeases<T extends object>(store: Pick<RunStore, 'id' | 'save' | 'withVolume'>,
  record: RunRecord, plan: Plan, backend: CreationEngine<T> | undefined, pinEngine: () => Promise<void>): Leases {
  const attached = new Map<string, VolumeRecord>();
  return {
    names: () => attached.keys(),
    async verify(volume) {
      const retained = attached.get(volume);
      if (!retained) return false;
      if (!backend) throw new RunError('ENGINE_UNAVAILABLE', 'The recorded engine could not be verified.');
      verifyVolume(retained, await backend.inspect('volume', volume));
      return true;
    },
    authorize(logical, volume, target, readOnly, noCopy) {
      const retained = attached.get(volume);
      if (retained) {
        const allowed = plan.capabilities.containers.find(({ id }) => id === logical)?.storage;
        if (!noCopy || !allowed?.some((mount) => mount.lifetime === 'persistent' &&
            mount.source === retained.source && mount.target === target && (mount.readOnly ?? false) === (readOnly ?? false))) {
          throw new RunError('TRUST_PERSISTENT_VOLUME', 'The container mount is outside the approved plan.');
        }
      }
    },
    async attachVolume(workload, source, target, readOnly) {
      const allowed = plan.capabilities.containers.find(({ id }) => id === workload)?.storage;
      if (!allowed?.some((mount) => mount.lifetime === 'persistent' && mount.source === source &&
          mount.target === target && (mount.readOnly ?? false) === readOnly && mount.noCopy === true)) {
        throw new RunError('TRUST_PERSISTENT_VOLUME', 'The plan does not grant this attachment.');
      }
      const engine = backend;
      if (engine?.type !== 'docker' || !supports(engine, 'persistent-volumes')) {
        throw new RunError('PROVIDER_CAPABILITY', 'The runtime cannot provide persistent-volumes.');
      }
      await pinEngine();
      if (!store.id || !record.engine) throw new RunError('ENGINE_UNAVAILABLE', 'The recorded engine could not be verified.');
      const scope = { store: store.id, tree: record.tree, profile: plan.profile.name, engine: record.engine, source };
      const key = volumeKey(scope);
      // A crash between taking a lease and creating a container must still be reconcilable.
      record.volumeKeys ??= [];
      if (!record.volumeKeys.includes(key)) {
        record.volumeKeys.push(key);
        await store.save(record);
      }
      const retained = await store.withVolume(key, (journal) => acquireVolume(journal, scope, record.id, {
        inspect: (id) => engine.inspect('volume', id),
        async create({ name, marks }) {
          const [intent] = await engine.plan([{ kind: 'volume', name, marks }]);
          if (!intent) throw new RunError('ENGINE_RESPONSE', 'Missing volume intent.');
          return engine.create(intent);
        },
      }));
      const { name } = volumeIntent(retained);
      attached.set(name, retained);
      return name;
    },
  };
}
