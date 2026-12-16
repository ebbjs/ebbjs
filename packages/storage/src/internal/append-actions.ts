import type { Action } from "@ebbjs/core";
import type { ActionLog, AppendOptions, LoggedAction } from "../types/action-log";
import type { EntityStore } from "../types/entity-store";
import { appendWritePlanFor } from "./append-writes";
import type { WriteQueue } from "./write-queue";

export interface CreateActionsOptions {
  readonly actionLog: ActionLog;
  readonly entityStore: EntityStore;
  readonly queue: WriteQueue;
}

/**
 * The append pipeline every adapter shares: log the Actions, then land their
 * component writes and the applied position in one step.
 *
 * Everything that moves the log or the rows runs on `queue`; the reads do not,
 * so a read never waits behind a slow write. That is what makes `append`,
 * `appendMany`, `clear` and the adapter's `reset` safe to call concurrently —
 * a caller never has to serialize them itself.
 */
export const createActions = ({
  actionLog,
  entityStore,
  queue,
}: CreateActionsOptions): ActionLog => {
  /**
   * The durable half of an append, inside its queue member. Both the watermark
   * read and the row write happen here, so a concurrent append cannot advance
   * the watermark between them. The batch's component writes land in one pass:
   * batched append must not fall back to a write per Update.
   */
  const writePlanOf = async (
    entries: readonly LoggedAction[],
    options?: AppendOptions,
  ): Promise<void> => {
    const plan = await appendWritePlanFor(
      entries,
      await entityStore.appliedPosition(),
      (afterPosition) => actionLog.readTail(afterPosition),
    );
    await entityStore.writeComponents(plan.writes, {
      appliedPosition: plan.appliedPosition,
      versionOf: options?.versionOf,
    });
  };

  return {
    append: (action: Action, options?: AppendOptions) =>
      queue(async () => {
        const entry = await actionLog.append(action);
        await writePlanOf([entry], options);
        return entry;
      }),

    appendMany: (actions: readonly Action[], options?: AppendOptions) =>
      queue(async () => {
        const entries = await actionLog.appendMany(actions);
        await writePlanOf(entries, options);
        return entries;
      }),

    readTail: (afterPosition: number) => actionLog.readTail(afterPosition),

    lastPosition: () => actionLog.lastPosition(),

    getAll: () => actionLog.getAll(),

    getForEntity: (entityId: string) => actionLog.getForEntity(entityId),

    // The raw stores rather than the queued `actions`: a queued member calling
    // another queued member would wait on itself.
    clear: () => queue(() => clearStores({ actionLog, entityStore })),
  };
};

/**
 * Empty the log and the rows as one step. Shared by `clear` and an adapter's
 * `reset`, which differs only in also dropping the group cursors.
 */
export const clearStores = async ({
  actionLog,
  entityStore,
}: Pick<CreateActionsOptions, "actionLog" | "entityStore">): Promise<void> => {
  await actionLog.clear();
  await entityStore.reset();
};
