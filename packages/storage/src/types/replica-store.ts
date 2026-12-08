import type { RowEntry } from "../replica/row-index";

/**
 * The persisted form of the materialized replica — the replica at rest.
 *
 * `position` is the `ActionLog` append cursor the record was taken at:
 * load is `record ⊕ readTail(record.position)`. `revision` is the
 * replica's observable-content version at that point. `entries` is the
 * row list: one row index entry per row, carrying its existence, the
 * components it bears, their versions, its edges and its membership.
 *
 * A record holds no row bodies. The values a query may read are the ones
 * `RowEntry.fields` keeps (ADR 0007); every other value is the row store's,
 * and derived indices are rebuilt on load because IndexedDB cannot index
 * nested `FieldValue` paths, express live-row filtering, or query a stored
 * map.
 *
 * The record is a snapshot of the materialized view, not a durability claim:
 * the entity store already has every synced row, so a record only makes a cold
 * start cheaper. It is also the feed's baseline (ADR 0004), which is why its
 * element is `RowEntry` and nothing derived from it.
 */
export interface ReplicaRecord {
  /** Shape version of this record. A record of an unknown format reads as absent. */
  readonly format: number;
  /** The log position the record was taken at. */
  readonly position: number;
  /** The replica's revision when the record was taken. */
  readonly revision: number;
  /** The row list as it stood in the index. */
  readonly entries: readonly RowEntry[];
}

/**
 * ReplicaStore — single-slot persistence for the materialized replica.
 *
 * Only ever a fast path. Correctness never depends on the record
 * existing: an absent or corrupt record reads as `null` so the caller
 * falls back to full log replay rather than hydrating a partial base.
 */
export interface ReplicaStore {
  load(): Promise<ReplicaRecord | null>;
  save(record: ReplicaRecord): Promise<void>;
  clear(): Promise<void>;
}
