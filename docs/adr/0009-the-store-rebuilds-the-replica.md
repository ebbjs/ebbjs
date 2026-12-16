# 0009 — The durable store rebuilds the replica; there is no saved record

**Status:** accepted

ADR 0008 §5 called a replica's row index and saved record fast paths over the
same stored data and left the snapshot in `StorageAdapter` until #1038. This
records #1038's answer: the saved replica record is deleted. The durable row
store is the single source of truth, and a cold start rebuilds the row index
from it.

## Context

The client kept a durable snapshot — one `ReplicaRecord` (a row list plus a
position and revision) in a `replica` object store — and rewrote it whole on a
save interval and action threshold. It was derived state kept in a second
durable place, with the hazard #1038 names: a snapshot that omitted a row
could not restore it because its log position had already passed the row's
Actions. #980 had also made the per-component store current at append, so the
snapshot no longer answered anything the store did not.

One field was not derivable from the store: the per-row component version
stamps read migrations consult (#804). The declaration is a client concept
(`createReplica({ versions })`, `createComponentMigrations`), and the
`StorageAdapter` is host-constructed, so the store knew no declarations. A
stamp living only in a component record would also force a cold start to read
map-shaped bodies to learn which versions they were written at.

## Decision

1. There is no saved replica record. `StorageAdapter` composes only `actions`,
   `entities`, `cursors` and `outbox`; the `replica` and `replicaCursor` object
   stores and `ReplicaStore` are deleted. The store's own `EBB_SCHEMA_VERSION`
   is the only shape gate; it discards rather than migrates.
2. A cold start rebuilds the row index from the durable store. `EntityStore`
   scans the `rows` envelope, carried sets, version stamps, and the `ebb/link`
   and `ebb/membership` adjacency, reading only leaf and `ebb/*` component
   values (`EntityStore.rebuildRows`). A declared map-shaped user component
   (`isMapSchema`) is named in the entry and its value is never read; an
   undeclared or schema-less component is read so schema-less clients keep
   their rows.
3. The per-row component version stamps have a durable home on the `rows`
   record. The store writes and updates them in the same transaction as
   `writeComponents`; a dropped component loses its stamp, and a whole-row
   `set` retains the stamps of components it keeps while leaving newly
   introduced components unstamped. The client supplies the declaration through
   `actions.append(action, { versionOf })`, `actions.appendMany(actions, {
versionOf })`, and `writeComponents(writes, { versionOf })`; absent leaves
   existing stamps alone. `Replica.load`'s rule that an unstamped carried
   component falls back to its declared version still applies to an entry
   missing a stamp.
4. The rebuild uses `appliedPosition` as its start position and seeds the
   revision from `lastPosition()`. The writer repairs only
   `readTail(appliedPosition)` into the store with `appliedPosition` and
   `versionOf` before ingesting the tail; both writers and readers ingest it.
   The durable outbox overlay is applied after the tail. A scope-evicted group
   rejoin runs the same full rebuild because the store is unscoped.
5. Option A (rebuild from the store) is unconditional. The measured cold-start
   cost on the #977 fixture is evidence for later optimization, not a gate and
   not a reason to keep a renamed snapshot record.
6. `ReplicaRecord` survives as a pure in-memory value shape `{ position,
revision, entries }` over `RowEntry`, with no `format`; `toRecord` and `load`
   are pure functions over entries for an in-memory baseline and the feed unit
   #986 names. No structured-clone flatten/adopt happens at that boundary.

## Consequences

- One durable source of truth for rows; the row index is derived at cold start
  and kept current from the Action log.
- A cold start reads no removable component's value. Its cost is a `rows` scan
  plus small per-leaf reads instead of one whole-record read.
- `persistReplica`, the save interval and action threshold, the record format
  guard, `evictedBackup`, `withRetainedRows`, and `mergeReplicaRecords` are
  gone; a cold start and a scope rejoin share one rebuild.
- The schema bumps to 21 with a reset gate that discards databases carrying
  rows without version stamps or the deleted snapshot stores.

References: #1038, #977, #966, #986; ADR 0004, ADR 0007, ADR 0008.
