import { openDB, type IDBPDatabase } from "idb";
import type { StorageAdapter } from "../types/storage-adapter";
import { clearStores, createActions } from "../internal/append-actions";
import { createReadBase } from "../internal/read-base";
import { createWriteQueue } from "../internal/write-queue";
import type { OpenWriteUnit } from "../internal/write-unit";
import {
  abortWriteTransaction,
  openWriteTransaction,
  readAppliedPositionInTransaction,
  type IndexedDBWriteScope,
} from "./write-scope.indexeddb";
import { createEbbStores, DEFAULT_DB_NAME, EBB_SCHEMA_VERSION, type EbbDBSchema } from "./schema";

import { createIndexedDBActionLog, readTailInTransaction } from "./action-log.indexeddb";
import { createIndexedDBCursorStore } from "./cursor-store.indexeddb";
import { createIndexedDBEntityStore } from "./entity-store.indexeddb";
import { createIndexedDBOutboxStore } from "./outbox-store.indexeddb";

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
 * One write queue per adapter instance serializes `actions.append`,
 * `actions.appendMany`, `actions.clear`, `reset` and `readBase`, so a caller
 * never orders them itself: an append cannot land its rows after a later
 * append's, a reset cannot wipe the log under an append that then writes rows
 * the log never held, and no append interleaves with a base observation or
 * tail repair (#1063). Each append opens one readwrite transaction over
 * `actions`, `rows`, `components`, `relationships` and `sequence`, so its log
 * entry, component rows and indices, applied position and any tail repair
 * commit or roll back together (#1069). Other reads are not queued.
 *
 * Single-tab ownership is assumed for v1. Multi-tab coordination is
 * out of scope per issue #145; the queue is per instance, so it does not
 * coordinate writers across tabs.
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
  const entityStore = createIndexedDBEntityStore(db);
  const cursorStore = createIndexedDBCursorStore(db);
  const outboxStore = createIndexedDBOutboxStore(db);
  const queue = createWriteQueue();

  const openWriteUnit: OpenWriteUnit<IndexedDBWriteScope> = () => {
    const transaction = openWriteTransaction(db, [
      "actions",
      "rows",
      "components",
      "relationships",
      "sequence",
    ]);
    return {
      scope: { transaction },
      appliedPosition: () => readAppliedPositionInTransaction(transaction),
      readTail: (afterPosition) => readTailInTransaction(transaction, afterPosition),
      commit: () => transaction.done,
      abort: () => abortWriteTransaction(transaction),
    };
  };

  return {
    actions: createActions<IndexedDBWriteScope>({ actionLog, entityStore, queue, openWriteUnit }),

    entities: entityStore,

    readBase: createReadBase({ actionLog, entityStore, queue }),

    cursors: cursorStore,

    outbox: outboxStore,

    async reset(): Promise<void> {
      await queue(async () => {
        await clearStores({ actionLog, entityStore });
        // A wiped log invalidates every group's cursor: resuming from one would
        // claim a view complete that is no longer held.
        await cursorStore.clear();
      });
    },
  };
};
