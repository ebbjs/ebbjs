import type { ReplicaRecord, ReplicaStore } from "../types/replica-store";
import {
  adoptReplicaRecord,
  isValidReplicaRecord,
  toWireReplicaRecord,
} from "../internal/replica-record";

/**
 * MemoryReplicaStore — single-slot in-memory ReplicaStore.
 *
 * The saved value is held untyped and validated on read, so a corrupt
 * write reads back as `null` (full replay) rather than hydrating a
 * partial base. Saving flattens resident map containers to their wire
 * shape and loading adopts them back, so a record always crosses this
 * boundary as plain data — the same shape the IndexedDB store and the
 * feed carry.
 */
export const createMemoryReplicaStore = (): ReplicaStore => {
  let stored: unknown = null;

  return {
    async load(): Promise<ReplicaRecord | null> {
      return isValidReplicaRecord(stored) ? adoptReplicaRecord(stored) : null;
    },

    async save(record: ReplicaRecord): Promise<void> {
      stored = toWireReplicaRecord(record);
    },

    async clear(): Promise<void> {
      stored = null;
    },
  };
};
