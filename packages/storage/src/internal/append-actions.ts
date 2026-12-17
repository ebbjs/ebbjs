import type { Action } from "@ebbjs/core";
import type { ActionLog, AppendOptions, LoggedAction } from "../types/action-log";
import type { EntityStore } from "../types/entity-store";
import { appendWritePlanFor } from "./append-writes";
import type { WriteQueue } from "./write-queue";
import type { OpenWriteUnit, ScopedActionLog, ScopedEntityStore, WriteUnit } from "./write-unit";

export interface CreateActionsOptions<TScope> {
  readonly actionLog: ScopedActionLog<TScope>;
  readonly entityStore: ScopedEntityStore<TScope>;
  readonly queue: WriteQueue;
  readonly openWriteUnit: OpenWriteUnit<TScope>;
}

/**
 * The append pipeline every adapter shares: log the Actions, then land their
 * component writes and the applied position in one step.
 *
 * Everything that moves the log or the rows runs on `queue`; the reads do not,
 * so a read never waits behind a slow write. Each queued write opens one write
 * unit that owns the watermark, tail and store operations, so on IndexedDB the
 * log entry, watermark reads, tail repair, component writes and applied
 * position share a single readwrite transaction. The memory adapter's unit has
 * no transaction, so the queue alone keeps its steps in log order and a failed
 * write can still leave a gap for the tail repair.
 */
export const createActions = <TScope>({
  actionLog,
  entityStore,
  queue,
  openWriteUnit,
}: CreateActionsOptions<TScope>): ActionLog => {
  const inWriteUnit = async <T>(run: (unit: WriteUnit<TScope>) => Promise<T>): Promise<T> => {
    const unit = openWriteUnit();
    try {
      const result = await run(unit);
      await unit.commit();
      return result;
    } catch (error) {
      await unit.abort();
      throw error;
    }
  };

  /**
   * The durable half of an append, inside its queue member and write unit.
   * The watermark read, any tail repair and the row write happen here, with
   * the log append, so a concurrent append cannot advance the watermark
   * between them. The batch's component writes land in one pass: batched
   * append must not fall back to a write per Update.
   */
  const writePlanOf = async (
    unit: WriteUnit<TScope>,
    entries: readonly LoggedAction[],
    options: AppendOptions | undefined,
  ): Promise<void> => {
    const plan = await appendWritePlanFor(entries, await unit.appliedPosition(), (afterPosition) =>
      unit.readTail(afterPosition),
    );
    await entityStore.writeComponents(
      plan.writes,
      { appliedPosition: plan.appliedPosition, versionOf: options?.versionOf },
      unit,
    );
  };

  return {
    append: (action: Action, options?: AppendOptions) =>
      queue(() =>
        inWriteUnit(async (unit) => {
          const entry = await actionLog.append(action, undefined, unit);
          await writePlanOf(unit, [entry], options);
          return entry;
        }),
      ),

    appendMany: (actions: readonly Action[], options?: AppendOptions) =>
      queue(() =>
        inWriteUnit(async (unit) => {
          const entries = await actionLog.appendMany(actions, undefined, unit);
          await writePlanOf(unit, entries, options);
          return entries;
        }),
      ),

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
}: {
  readonly actionLog: Pick<ActionLog, "clear">;
  readonly entityStore: Pick<EntityStore, "reset">;
}): Promise<void> => {
  await actionLog.clear();
  await entityStore.reset();
};
