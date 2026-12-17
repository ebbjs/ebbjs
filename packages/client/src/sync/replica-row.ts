import type { Entity } from "@ebbjs/core";
import type { Replica, StorageAdapter } from "@ebbjs/storage/types";

/**
 * The two sources a row read consults, passed together so one name carries the
 * fallback rule wherever it applies.
 */
export interface LocalView {
  readonly replica: Replica;
  readonly storage: StorageAdapter;
}

/**
 * Read a row through the replica, loading any carried component whose value is
 * not resident through the replica's store seam. `components` narrows that load
 * to the names the caller reads; a name the row does not carry is ignored. A
 * row the replica does not hold reads as absent: the replica is the one owner
 * of row presence.
 */
export async function readReplicaRow(
  replica: Replica,
  id: string,
  components?: readonly string[],
): Promise<Entity | null> {
  const row = replica.get(id);
  if (row === undefined) return null;
  const carried = replica.carriedComponents(id);
  const requested = (components ?? carried).filter((component) => carried.includes(component));
  const missing = requested.filter((component) => !replica.isComponentResident(id, component));
  if (missing.length === 0) return row;
  const release = await replica.hold(id, missing);
  try {
    return replica.get(id) ?? null;
  } finally {
    release();
  }
}

/**
 * Read one row from the local view plus the committed store: the replica's
 * composed row when it holds the id, and the store only for an id it does not —
 * an evicted or out-of-scope row. The store never overrides a row the replica
 * holds, so a dropped or tombstoned row stays absent.
 */
export async function readLocalViewOrStoreRow(view: LocalView, id: string): Promise<Entity | null> {
  const local = await readReplicaRow(view.replica, id);
  if (local !== null) return local;
  return view.storage.entities.get(id);
}
