import type { LoggedAction } from "../types/action-log";
import type { ComponentWrite } from "../types/entity-store";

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
