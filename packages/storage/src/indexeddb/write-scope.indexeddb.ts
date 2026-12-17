import type { IDBPDatabase, IDBPTransaction, StoreNames } from "idb";
import { APPLIED_POSITION_SEQUENCE_ID, type EbbDBSchema } from "./schema";

export type WriteTransaction = IDBPTransaction<EbbDBSchema, StoreNames<EbbDBSchema>[], "readwrite">;

/** The write scope the IndexedDB adapter hands its stores: one transaction. */
export interface IndexedDBWriteScope {
  readonly transaction: WriteTransaction;
}

/** Open one readwrite transaction with its abort rejection observed. */
export const openWriteTransaction = (
  db: IDBPDatabase<EbbDBSchema>,
  stores: readonly StoreNames<EbbDBSchema>[],
): WriteTransaction => {
  const transaction = db.transaction([...stores], "readwrite");
  // Observe the rejection here so a failed write surfaces its own error rather
  // than leaving a second unhandled rejection.
  void transaction.done.catch(() => {});
  return transaction;
};

/** Abort a transaction and wait for it to settle before surfacing the failure. */
export const abortWriteTransaction = async (transaction: WriteTransaction): Promise<void> => {
  try {
    transaction.abort();
  } catch {
    // Already finished; surface the original failure.
  }
  await transaction.done.catch(() => {});
};

/** The store's applied log position, read on the unit's transaction. */
export const readAppliedPositionInTransaction = async (
  transaction: WriteTransaction,
): Promise<number> => {
  const row = await transaction.objectStore("sequence").get(APPLIED_POSITION_SEQUENCE_ID);
  return row?.value ?? 0;
};
