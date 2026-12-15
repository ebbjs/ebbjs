import type { IDBPDatabase } from "idb";
import type { DirtyMark, DirtyTracker } from "../types/dirty-tracker";
import type { EbbDBSchema } from "./schema";

/**
 * IndexedDB-backed DirtyTracker.
 *
 * Each dirty entity is one row in the `dirty` object store keyed by
 * entityId. The store carries an index on `model` so
 * `getDirtyForModel` can answer without a full scan; `getDirty` reads the
 * store's keys.
 */
export const createIndexedDBDirtyTracker = (db: IDBPDatabase<EbbDBSchema>): DirtyTracker => {
  return {
    async mark(entityId: string, model: string): Promise<void> {
      const existing = await db.get("dirty", entityId);
      if (existing) return;
      await db.put("dirty", { entityId, model } as EbbDBSchema["dirty"]["value"]);
    },

    async markMany(marks: readonly DirtyMark[]): Promise<void> {
      if (marks.length === 0) return;
      const tx = db.transaction("dirty", "readwrite");
      void tx.done.catch(() => {});
      try {
        // A page's marks share one transaction and one read of the already-marked set.
        const existing = new Set((await tx.store.getAllKeys()).map((key) => key as string));
        for (const { entityId, model } of marks) {
          if (existing.has(entityId)) continue;
          existing.add(entityId);
          await tx.store.put({ entityId, model });
        }
        await tx.done;
      } catch (error) {
        try {
          tx.abort();
        } catch {
          // The transaction already finished; the original error is what matters.
        }
        throw error;
      }
    },

    async isDirty(entityId: string): Promise<boolean> {
      const row = await db.get("dirty", entityId);
      return row !== undefined;
    },

    async getDirtyForModel(model: string): Promise<readonly string[]> {
      const rows = await db.getAllFromIndex("dirty", "model", model);
      return rows.map((row) => row.entityId as string);
    },

    async getDirty(): Promise<readonly string[]> {
      const keys = await db.getAllKeys("dirty");
      return keys.map((key) => key as string);
    },

    async clear(entityId: string): Promise<void> {
      await db.delete("dirty", entityId);
    },

    async clearAll(): Promise<void> {
      await db.clear("dirty");
    },
  };
};
