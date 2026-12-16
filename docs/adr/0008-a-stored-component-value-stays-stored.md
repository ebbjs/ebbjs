# 0008 — A stored component value stays stored; its indices do not replace it

**Status:** accepted — §5 is superseded by [ADR 0009](0009-the-store-rebuilds-the-replica.md): the saved record is deleted and the durable store rebuilds the replica on a cold start

#980 asks two things at once: a row store that reads and writes one component at
a time, and an answer to whether keeping the derived index data current without
writing values removes the need for a stored value at all. This records the
answer: no. The per-component value is the shared source of truth; the model,
component and edge indices are derived, rebuildable views of it.

## Context

The row index (#971) already separates a row's entry — its envelope, carried
components, versions, edges and membership — from the values a query does not
need to hold. ADR 0007 makes a map-shaped user component removable from memory,
so a replica routinely carries a component whose value it does not hold.

The durable store could therefore have been nothing but the derived data: the
model an id is filed under, which components it carries, and its edges. A
replica could then rebuild every value from the Action log when a projection
needed it. #980 measured the cost of that shape and rejected it:

- a projection would replay the log for a value the writer has already applied;
- a reader without the writer (§#970, ADR 0004) materializes nothing of its
  own, so a cold value would be a round trip to the writer rather than a store
  read;
- the saved replica record (#977) is one instance's fast path. It is copied per
  instance and can be discarded; it is not the shared source of truth.

## Decision

1. The per-component store keeps one value per `(id, component)`. The row
   envelope (`rows`) records existence, model and timestamps; `components`
   records the values; `relationships` records the edge and membership index.
2. The model index, component index and adjacency index are derived from those
   records and maintained in the same transaction as the row write (#272). A
   write updates the indices without rewriting the component values it does not
   name.
3. The indices answer existence-shaped questions — which ids a model has, which
   components a row carries, which sources point at a target — without reading
   a value. They do not answer projection: a component value is still read from
   the value record.
4. The Action log remains the source of truth for history; the per-component
   store is the materialized current state a reader may read directly. A writer
   writes a component before it publishes the revision that names it (#970).
   The writer applies each component's Updates in delivery order, matching the
   materialization that produces the revision; the legacy gsn-sorted replay in
   `EntityStore.get` is the dual read path #1038 deletes.
5. A replica's row index and saved record are fast paths over the same data.
   Neither substitutes for the stored value, and neither is the shared store.
   _(Superseded by ADR 0009: there is no saved record; the store rebuilds the
   row index from `rows`, `components` and the adjacency index.)_

## Consequences

- A non-writer reads a component directly from the store, read-only, and never
  waits on the writer (#970).
- A value a query cannot read from memory is one record read, not a log replay.
- The derived indices are rebuildable and never hold the only copy of a value.
- The store pays for one record per component. #989 interns the repeated ids and
  component names; #975 decides which values may leave memory.
- The snapshot and the dirty tracker stay in `StorageAdapter` until #1038, which
  deletes them after the dual read model is collapsed. #980 does not widen their
  role beyond the legacy reads that still need them.

References: #965, #970, #971, #973, #975, #977, #980, #1038; ADR 0004, ADR 0007.
