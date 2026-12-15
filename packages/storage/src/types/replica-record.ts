import type { RowEntry } from "../replica/row-index";

/**
 * The materialized replica at rest as a pure value.
 *
 * `position` is the `ActionLog` append cursor the base was materialized at:
 * load is `record ⊕ readTail(record.position)`. `revision` is the replica's
 * observable-content version. `entries` is the row list: one row index entry
 * per row, carrying its existence, the components it bears, their versions,
 * its edges and its membership.
 *
 * A record holds no row bodies. The values a query may read are the ones
 * `RowEntry.fields` keeps (ADR 0007); every other value is the row store's,
 * and derived indices are rebuilt on load because IndexedDB cannot index
 * nested `FieldValue` paths, express live-row filtering, or query a stored
 * map.
 *
 * The record is not a durable artifact: the entity store is the one durable
 * source and a cold start rebuilds the row list from it (ADR 0009). The value
 * shape survives for in-memory baselines and the feed's element (#986), which
 * is why its element is `RowEntry` and nothing derived from it.
 */
export interface ReplicaRecord {
  /** The log position the record was taken at. */
  readonly position: number;
  /** The replica's revision when the record was taken. */
  readonly revision: number;
  /** The row list as it stood in the index. */
  readonly entries: readonly RowEntry[];
}
