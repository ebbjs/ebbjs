import type { IDBPDatabase, IDBPTransaction, StoreNames } from "idb";
import type { WriteUnit } from "../internal/write-unit";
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

/** Run one readwrite transaction over `stores`, committing or rolling back as a unit. */
export const runWriteTransaction = async <T>(
  db: IDBPDatabase<EbbDBSchema>,
  stores: readonly StoreNames<EbbDBSchema>[],
  run: (transaction: WriteTransaction) => Promise<T>,
): Promise<T> => {
  const transaction = openWriteTransaction(db, stores);
  try {
    const result = await run(transaction);
    await transaction.done;
    return result;
  } catch (error) {
    await abortWriteTransaction(transaction);
    throw error;
  }
};

/** Run a store operation inside the unit's transaction, or one new transaction. */
export const inWriteScope = <T>(
  db: IDBPDatabase<EbbDBSchema>,
  stores: readonly StoreNames<EbbDBSchema>[],
  unit: WriteUnit<IndexedDBWriteScope> | undefined,
  run: (transaction: WriteTransaction) => Promise<T>,
): Promise<T> => {
  const scope = unit?.scope;
  if (scope !== undefined) return run(scope.transaction);
  return runWriteTransaction(db, stores, run);
};

/** The store's applied log position, read on the unit's transaction. */
export const readAppliedPositionInTransaction = async (
  transaction: WriteTransaction,
): Promise<number> => {
  const row = await transaction.objectStore("sequence").get(APPLIED_POSITION_SEQUENCE_ID);
  return row?.value ?? 0;
};
