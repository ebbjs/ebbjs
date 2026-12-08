import type { IDBPDatabase } from "idb";
import {
  adoptReplicaRecord,
  isValidReplicaRecord,
  toWireReplicaRecord,
} from "../internal/replica-record";
import type { ReplicaRecord, ReplicaStore } from "../types/replica-store";
import { REPLICA_CURSOR_ID, type EbbDBSchema } from "./schema";

/**
 * IndexedDB-backed ReplicaStore.
 *
 * The entries live in the `replica` store keyed by `[model, id]`, so one
 * stored row is one index entry and a full `getAll` read is append-order
 * independent. The `position` / `revision` watermark lives in the single
 * `replicaCursor` row. On load the cursor is read first: an absent or
 * structurally invalid cursor — or a malformed entry in the row store — reads
 * as `null`, so the caller falls back to full log replay rather than hydrating
 * a partial base.
 *
 * Saving flattens resident map containers to their wire shape and loading
 * adopts them back: a record is a structured-clone payload, so it is plain
 * data on both sides of this boundary.
 */
export const createIndexedDBReplicaStore = (db: IDBPDatabase<EbbDBSchema>): ReplicaStore => {
  return {
    async load(): Promise<ReplicaRecord | null> {
      const tx = db.transaction(["replica", "replicaCursor"], "readonly");
      const cursor = await tx.objectStore("replicaCursor").get(REPLICA_CURSOR_ID);
      if (cursor === undefined) {
        await tx.done;
        return null;
      }
      const entries = await tx.objectStore("replica").getAll();
      await tx.done;

      const record = {
        format: cursor.format,
        position: cursor.position,
        revision: cursor.revision,
        entries,
      };
      return isValidReplicaRecord(record) ? adoptReplicaRecord(record) : null;
    },

    async save(record: ReplicaRecord): Promise<void> {
      const wire = toWireReplicaRecord(record);
      const tx = db.transaction(["replica", "replicaCursor"], "readwrite");
      const rows = tx.objectStore("replica");
      await rows.clear();
      for (const entry of wire.entries) {
        await rows.put(entry);
      }
      await tx.objectStore("replicaCursor").put({
        id: REPLICA_CURSOR_ID,
        format: wire.format,
        position: wire.position,
        revision: wire.revision,
      });
      await tx.done;
    },

    async clear(): Promise<void> {
      const tx = db.transaction(["replica", "replicaCursor"], "readwrite");
      await tx.objectStore("replica").clear();
      await tx.objectStore("replicaCursor").clear();
      await tx.done;
    },
  };
};
