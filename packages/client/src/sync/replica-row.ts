import type { Entity } from "@ebbjs/core";
import type { Replica, StorageAdapter } from "@ebbjs/storage/types";

/**
 * Read a row through the replica, loading any carried component whose value is
 * not resident through the replica's store seam. Restrict to `components` when
 * the caller only needs those. A row the replica does not hold reads as absent:
 * the replica is the one owner of row presence.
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
 * Read one row from the local view: the replica's composed row when it holds
 * the id, otherwise the committed store. The replica overlay and its
 * materialized carried components win; an evicted or out-of-scope row still
 * falls back to the committed store.
 */
export async function readLocalViewRow(
  replica: Replica,
  storage: StorageAdapter,
  id: string,
): Promise<Entity | null> {
  const local = await readReplicaRow(replica, id);
  if (local !== null) return local;
  return storage.entities.get(id);
}
