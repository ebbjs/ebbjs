import type { Entity } from "@ebbjs/core";
import type { Replica } from "@ebbjs/storage/types";

/**
 * Read a row through the replica, loading any carried component whose value is
 * not resident through the replica's store seam. A row the replica does not
 * hold reads as absent: the replica is the one owner of row presence.
 */
export async function readReplicaRow(replica: Replica, id: string): Promise<Entity | null> {
  const row = replica.get(id);
  if (row === undefined) return null;
  const missing = replica
    .carriedComponents(id)
    .filter((component) => !replica.isComponentResident(id, component));
  if (missing.length === 0) return row;
  const release = await replica.hold(id, missing);
  try {
    return replica.get(id) ?? null;
  } finally {
    release();
  }
}
