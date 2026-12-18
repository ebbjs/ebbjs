import type { StorageAdapter } from "../types/storage-adapter";
import { clearStores, createActions } from "../internal/append-actions";
import { createReadBase } from "../internal/read-base";
import { createWriteQueue } from "../internal/write-queue";
import type { OpenWriteUnit } from "../internal/write-unit";

import { createMemoryActionLog } from "./action-log.memory";
import { createMemoryEntityStore } from "./entity-store.memory";
import { createMemoryCursorStore } from "./cursor-store.memory";
import { createMemoryOutboxStore } from "./outbox-store.memory";

/**
 * MemoryAdapter — in-memory implementation of StorageAdapter for v1.
 *
 * ## Composition
 * - ActionLog — stores actions, provides entity-level queries
 * - EntityStore — durable per-component row store
 * - CursorStore — per-group GSN cursors
 * - OutboxStore — durable pending local Actions; a detected conflict is
 *   a status + payload on its outbox row
 *
 * ## Usage
 * ```typescript
 * const storage = createMemoryAdapter();
 *
 * // On action receipt:
 * await storage.actions.append(action);
 *
 * // On entity read:
 * const entity = await storage.entities.get(entityId);
 *
 * // On query:
 * const entities = await storage.entities.query("todo");
 * ```
 *
 * ## Sync with Server
 * The adapter maintains local state only. Sync with the server requires:
 * 1. Receiving actions from server (append to ActionLog)
 * 2. Sending local changes to server (future: outbox/writes)
 *
 * ## Concurrency
 * One write queue per adapter instance serializes `actions.append`,
 * `actions.appendMany`, `actions.clear`, `reset` and `readBase`, so a caller
 * never orders them itself: an append cannot land its rows after a later
 * append's, a reset cannot wipe the log under an append that then writes rows
 * the log never held, and no append interleaves with a base observation or
 * tail repair (#1063). The memory adapter's write unit has no transaction: the
 * queue orders the append's steps, and a failed component write can still
 * leave a log tail for the repair path (#1069). Other reads are not queued.
 */
export const createMemoryAdapter = (): StorageAdapter => {
  const actionLog = createMemoryActionLog();
  const entityStore = createMemoryEntityStore();
  const cursorStore = createMemoryCursorStore();
  const outboxStore = createMemoryOutboxStore();
  const queue = createWriteQueue();
  const openWriteUnit: OpenWriteUnit<undefined> = () => ({
    scope: undefined,
    appliedPosition: () => entityStore.appliedPosition(),
    readTail: (afterPosition) => actionLog.readTail(afterPosition),
    commit: async () => {},
    abort: async () => {},
  });

  return {
    actions: createActions<undefined>({ actionLog, entityStore, queue, openWriteUnit }),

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
