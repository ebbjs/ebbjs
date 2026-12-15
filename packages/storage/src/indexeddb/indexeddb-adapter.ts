import { openDB, type IDBPDatabase } from "idb";
import type { Action } from "@ebbjs/core";
import type { LoggedAction } from "../types/action-log";
import type { StorageAdapter } from "../types/storage-adapter";
import { componentWritesOf, dirtyMarksOf } from "../internal/append-writes";
import { createEbbStores, DEFAULT_DB_NAME, EBB_SCHEMA_VERSION, type EbbDBSchema } from "./schema";

import { createIndexedDBActionLog } from "./action-log.indexeddb";
import { createIndexedDBCursorStore } from "./cursor-store.indexeddb";
import { createIndexedDBDirtyTracker } from "./dirty-tracker.indexeddb";
import { createIndexedDBEntityStore } from "./entity-store.indexeddb";
import { createIndexedDBOutboxStore } from "./outbox-store.indexeddb";
import { createIndexedDBReplicaStore } from "./replica-store.indexeddb";

export interface IndexedDBAdapterOptions {
  /** The database to open. Defaults to `DEFAULT_DB_NAME`. */
  dbName?: string;
}

/**
 * Creates a `StorageAdapter` backed by IndexedDB.
 *
 * ## Usage
 * ```ts
 * const adapter = await createIndexedDBAdapter({ dbName: "my-app" });
 * await adapter.actions.append(action);
 * ```
 *
 * ## Browser-only
 * This adapter requires `indexedDB` in the global scope. In Node /
 * test environments it must be run inside a DOM environment that
 * provides the API (e.g. `happy-dom`).
 *
 * ## Concurrency
 * Single-tab ownership is assumed for v1. Multi-tab coordination is
 * out of scope per issue #145.
 *
 * ## Schema version
 * Opens at `EBB_SCHEMA_VERSION`; `openTestDb` opens the test schema at
 * the same version so the two cannot drift.
 */
export const createIndexedDBAdapter = async (
  options: IndexedDBAdapterOptions = {},
): Promise<StorageAdapter> => {
  const dbName = options.dbName ?? DEFAULT_DB_NAME;

  const db: IDBPDatabase<EbbDBSchema> = await openDB<EbbDBSchema>(dbName, EBB_SCHEMA_VERSION, {
    upgrade: createEbbStores,
  });

  const actionLog = createIndexedDBActionLog(db);
  const dirtyTracker = createIndexedDBDirtyTracker(db);
  const entityStore = createIndexedDBEntityStore(db, actionLog, dirtyTracker);
  const cursorStore = createIndexedDBCursorStore(db);
  const outboxStore = createIndexedDBOutboxStore(db);
  const replicaStore = createIndexedDBReplicaStore(db);

  return {
    actions: {
      async append(action: Action): Promise<LoggedAction> {
        const entry = await actionLog.append(action);
        await entityStore.writeComponents(componentWritesOf([entry]));
        await dirtyTracker.markMany(await dirtyMarksOf([action], entityStore));
        return entry;
      },

      async appendMany(actions: readonly Action[]): Promise<readonly LoggedAction[]> {
        const entries = await actionLog.appendMany(actions);
        // The page's component writes and dirty marks each land in one pass:
        // batched append must not fall back to a write per Update.
        await entityStore.writeComponents(componentWritesOf(entries));
        await dirtyTracker.markMany(await dirtyMarksOf(actions, entityStore));
        return entries;
      },

      async readTail(afterPosition: number): Promise<readonly LoggedAction[]> {
        return actionLog.readTail(afterPosition);
      },

      async lastPosition(): Promise<number> {
        return actionLog.lastPosition();
      },

      async getAll(): Promise<readonly Action[]> {
        return actionLog.getAll();
      },

      async getForEntity(entityId: string): Promise<readonly Action[]> {
        return actionLog.getForEntity(entityId);
      },

      async clear(): Promise<void> {
        await actionLog.clear();
        await dirtyTracker.clearAll();
        await entityStore.reset();
        await replicaStore.clear();
      },
    },

    entities: entityStore,

    dirtyTracker: {
      async mark(entityId: string, model: string): Promise<void> {
        await dirtyTracker.mark(entityId, model);
      },

      async markMany(marks): Promise<void> {
        await dirtyTracker.markMany(marks);
      },

      async isDirty(entityId: string): Promise<boolean> {
        return dirtyTracker.isDirty(entityId);
      },

      async getDirtyForModel(model: string): Promise<readonly string[]> {
        return dirtyTracker.getDirtyForModel(model);
      },

      async getDirty(): Promise<readonly string[]> {
        return dirtyTracker.getDirty();
      },

      async clear(entityId: string): Promise<void> {
        await dirtyTracker.clear(entityId);
      },

      async clearAll(): Promise<void> {
        await dirtyTracker.clearAll();
      },
    },

    cursors: cursorStore,

    outbox: outboxStore,

    replica: replicaStore,

    async isDirty(entityId: string): Promise<boolean> {
      return dirtyTracker.isDirty(entityId);
    },

    async reset(): Promise<void> {
      await actionLog.clear();
      await dirtyTracker.clearAll();
      await entityStore.reset();
      await replicaStore.clear();
      // A wiped log invalidates every group's cursor: resuming from one would
      // claim a view complete that is no longer held.
      await cursorStore.clear();
    },
  };
};
