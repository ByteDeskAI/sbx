import { open, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { validateVolume, type VolumeJournal, type VolumeReader, type VolumeRecord } from './volume-registry.ts';

interface JournalFiles {
  readJSON(target: string): Promise<unknown>;
  atomicJSON(directory: string, target: string, record: VolumeRecord): Promise<void>;
  withLock<T>(lock: string, effect: () => Promise<T>): Promise<T>;
  invalidStore(): Error;
  invalidRecord(): Error;
}

export interface VolumeFiles<TJournal extends VolumeReader = VolumeJournal> {
  volumeKeys(): Promise<string[]>;
  withVolume<T>(key: string, effect: (journal: TJournal) => Promise<T>): Promise<T>;
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

// Reuse the run store's private-file checks, transaction lock and durable writer.
// A store that has never been initialized has no volume inventory.
export function volumeFiles(path: string, storeId: unknown, files: JournalFiles): VolumeFiles {
  if (storeId !== undefined && typeof storeId !== 'string') throw files.invalidStore();
  return {
    async volumeKeys(): Promise<string[]> {
      if (!storeId) return [];
      return (await readdir(path)).filter((name) => /^volume-[a-f0-9]{64}\.json$/.test(name))
        .map((name) => name.slice(7, -5)).sort();
    },
    async withVolume<T>(key: string, effect: (journal: VolumeJournal) => Promise<T>): Promise<T> {
      if (!storeId || !/^[a-f0-9]{64}$/.test(key)) throw files.invalidStore();
      const target = join(path, 'volume-' + key + '.json');
      const lock = target + '.lock';
      try {
        const file = await open(lock, 'wx', 0o600);
        await file.close();
      } catch (error) {
        if (!hasCode(error, 'EEXIST')) throw error;
      }
      return files.withLock(lock, () => effect({
        async read(): Promise<VolumeRecord | null> {
          try {
            const record = validateVolume(key, await files.readJSON(target));
            if (record.store !== storeId) throw files.invalidRecord();
            return record;
          } catch (error) {
            if (hasCode(error, 'ENOENT')) return null;
            throw error;
          }
        },
        async save(record: VolumeRecord): Promise<void> {
          if (record.store !== storeId) throw files.invalidRecord();
          await files.atomicJSON(path, target, validateVolume(key, record));
        },
        async forget(): Promise<void> {
          await rm(target);
          const directory = await open(path, 'r');
          try { await directory.sync(); } finally { await directory.close(); }
        },
      }));
    },
  };
}
