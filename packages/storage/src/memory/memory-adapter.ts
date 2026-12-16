import type { Action } from "@ebbjs/core";
import type { LoggedAction } from "../types/action-log";
import type { StorageAdapter } from "../types/storage-adapter";
import { appendWritePlanFor } from "../internal/append-writes";

import { createMemoryActionLog } from "./action-log.memory";
import { createMemoryEntityStore } from "./entity-store.memory";
import { createMemoryCursorStore } from "./cursor-store.memory";
import { createMemoryOutboxStore } from "./outbox-store.memory";
import { createMemoryReplicaStore } from "./replica-store.memory";

/**
 * MemoryAdapter — in-memory implementation of StorageAdapter for v1.
 *
 * ## Composition
 * - ActionLog — stores actions, provides entity-level queries
 * - EntityStore — durable per-component row store
 * - CursorStore — per-group GSN cursors
 * - OutboxStore — durable pending local Actions; a detected conflict is
 *   a status + payload on its outbox row
 * - ReplicaStore — single-slot persisted replica; a fast path only, so a
 *   cleared action log invalidates it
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
 */
export const createMemoryAdapter = (): StorageAdapter => {
  const actionLog = createMemoryActionLog();
  const entityStore = createMemoryEntityStore();
  const cursorStore = createMemoryCursorStore();
  const outboxStore = createMemoryOutboxStore();
  const replicaStore = createMemoryReplicaStore();

  return {
    actions: {
      async append(action: Action): Promise<LoggedAction> {
        const entry = await actionLog.append(action);
        const plan = await appendWritePlanFor(
          [entry],
          await entityStore.appliedPosition(),
          (afterPosition) => actionLog.readTail(afterPosition),
        );
        await entityStore.writeComponents(plan.writes, {
          appliedPosition: plan.appliedPosition,
        });
        return entry;
      },

      async appendMany(actions: readonly Action[]): Promise<readonly LoggedAction[]> {
        const entries = await actionLog.appendMany(actions);
        // The page's component writes land in one pass: batched append must not
        // fall back to a write per Update.
        const plan = await appendWritePlanFor(
          entries,
          await entityStore.appliedPosition(),
          (afterPosition) => actionLog.readTail(afterPosition),
        );
        await entityStore.writeComponents(plan.writes, {
          appliedPosition: plan.appliedPosition,
        });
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
        await entityStore.reset();
        await replicaStore.clear();
      },
    },

    entities: entityStore,

    cursors: cursorStore,

    outbox: outboxStore,

    replica: replicaStore,

    async reset(): Promise<void> {
      await actionLog.clear();
      await entityStore.reset();
      await replicaStore.clear();
      // A wiped log invalidates every group's cursor: resuming from one would
      // claim a view complete that is no longer held.
      await cursorStore.clear();
    },
  };
};
