import type { LoggedAction } from "../types/action-log";
import type { ComponentWrite } from "../types/entity-store";

/**
 * The row-store writes for a batch of logged Actions. A fallback HLC covers a
 * repair of an Action that carries none; it is called once per Update.
 */
export const componentWritesOf = (
  entries: readonly LoggedAction[],
  fallbackHlc?: () => string,
): ComponentWrite[] => {
  const writes: ComponentWrite[] = [];
  for (const entry of entries) {
    for (const update of entry.added) {
      writes.push({ update, gsn: entry.action.gsn, hlc: entry.action.hlc ?? fallbackHlc?.() });
    }
  }
  return writes;
};

/**
 * Every Update an Action stores, not just one delivery's delta. A position
 * above the store's watermark has never been applied, so a missing or torn
 * first delivery needs the whole Action rather than only `entry.added`.
 */
export const fullComponentWritesOf = (entries: readonly LoggedAction[]): ComponentWrite[] => {
  const writes: ComponentWrite[] = [];
  for (const entry of entries) {
    for (const update of entry.action.updates) {
      writes.push({ update, gsn: entry.action.gsn, hlc: entry.action.hlc });
    }
  }
  return writes;
};

/** What an append writes to the row store, and the position that covers it. */
export interface AppendWritePlan {
  readonly writes: readonly ComponentWrite[];
  readonly appliedPosition?: number;
}

/**
 * Work out the component writes an append must make without letting the
 * watermark skip a row. A delivery whose position the store has not applied
 * replays the whole Action at that position; a prior gap is reconciled from
 * the log before the new page advances the watermark.
 */
export const appendWritePlanFor = async (
  entries: readonly LoggedAction[],
  appliedPosition: number,
  readTail: (afterPosition: number) => Promise<readonly LoggedAction[]>,
): Promise<AppendWritePlan> => {
  const newEntries = entries.filter((entry) => entry.position > appliedPosition);
  if (newEntries.length === 0) {
    return { writes: componentWritesOf(entries) };
  }

  const firstNew = Math.min(...newEntries.map((entry) => entry.position));
  const lastNew = Math.max(...newEntries.map((entry) => entry.position));
  if (firstNew > appliedPosition + 1) {
    const tail = (await readTail(appliedPosition)).filter((entry) => entry.position <= lastNew);
    const appliedEntries = entries.filter((entry) => entry.position <= appliedPosition);
    return {
      writes: [...componentWritesOf(appliedEntries), ...fullComponentWritesOf(tail)],
      appliedPosition: lastNew,
    };
  }

  const writes: ComponentWrite[] = [];
  const replayed = new Set<string>();
  for (const entry of entries) {
    if (entry.position <= appliedPosition) {
      writes.push(...componentWritesOf([entry]));
      continue;
    }
    if (replayed.has(entry.action.id)) {
      writes.push(...componentWritesOf([entry]));
      continue;
    }
    replayed.add(entry.action.id);
    writes.push(...fullComponentWritesOf([entry]));
  }
  return { writes, appliedPosition: lastNew };
};
