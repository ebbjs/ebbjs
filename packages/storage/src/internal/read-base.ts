import type { ActionLog } from "../types/action-log";
import type { EntityStore } from "../types/entity-store";
import type { BaseRead, ReadBaseOptions, StorageAdapter } from "../types/storage-adapter";
import { componentWritesOf } from "./append-writes";
import type { WriteQueue } from "./write-queue";

export interface CreateReadBaseOptions {
  readonly actionLog: ActionLog;
  readonly entityStore: EntityStore;
  readonly queue: WriteQueue;
}

/**
 * The durable base observed as one queue member: watermark, rebuilt rows, log
 * head and tail, in that order. Because it holds the write queue, no queued
 * append can land between the rebuild and the tail it returns, and a repair
 * writes the tail's components under the same member.
 */
export const createReadBase = ({
  actionLog,
  entityStore,
  queue,
}: CreateReadBaseOptions): StorageAdapter["readBase"] => {
  return (options?: ReadBaseOptions): Promise<BaseRead> =>
    queue(async () => {
      const appliedPosition = await entityStore.appliedPosition();
      const lastPosition = await actionLog.lastPosition();
      const rebuilt = await entityStore.rebuildRows({ readValue: options?.readValue });
      const tail = await actionLog.readTail(appliedPosition);
      const repair = options?.repair;
      if (repair !== undefined && tail.length > 0) {
        const last = tail[tail.length - 1];
        await entityStore.writeComponents(componentWritesOf(tail, repair.hlc), {
          appliedPosition: last.position,
          versionOf: repair.versionOf,
        });
      }
      return {
        appliedPosition,
        lastPosition,
        entries: rebuilt.entries,
        rows: rebuilt.rows,
        leafComponentsRead: rebuilt.leafComponentsRead,
        tail,
      };
    });
};
