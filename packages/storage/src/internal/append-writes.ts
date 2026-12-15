import { updateModel, type Action } from "@ebbjs/core";

import type { LoggedAction } from "../types/action-log";
import type { DirtyMark } from "../types/dirty-tracker";
import type { ComponentWrite, EntityStore } from "../types/entity-store";

/** The durable row-store writes a batch of appended Actions carries. */
export const componentWritesOf = (entries: readonly LoggedAction[]): ComponentWrite[] => {
  const writes: ComponentWrite[] = [];
  for (const entry of entries) {
    for (const update of entry.added) {
      writes.push({ update, gsn: entry.action.gsn, hlc: entry.action.hlc });
    }
  }
  return writes;
};

/**
 * The dirty marks an append implies, deduplicated by entity in first-seen
 * order so a batch matches what repeated `mark` calls would leave. A delete
 * names no model, so its model is read from the row envelope, never by
 * materializing the row.
 */
export const dirtyMarksOf = async (
  actions: readonly Action[],
  entityStore: EntityStore,
): Promise<DirtyMark[]> => {
  const marks: DirtyMark[] = [];
  const seen = new Set<string>();
  for (const action of actions) {
    for (const update of action.updates) {
      if (seen.has(update.subject_id)) continue;
      seen.add(update.subject_id);
      const model =
        updateModel(update) ?? (await entityStore.rowMeta(update.subject_id))?.model ?? "";
      marks.push({ entityId: update.subject_id, model });
    }
  }
  return marks;
};
