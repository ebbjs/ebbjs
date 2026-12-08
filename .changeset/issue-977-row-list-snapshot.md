---
"@ebbjs/storage": major
---

Save the replica as a row list rather than a set of full row bodies (#977).

`ReplicaRecord` is `{ format, position, revision, entries }`. `entries` is one
`RowEntry` per row — id, model, existence, the components it carries, their
versions, its edges, its membership, and the values ADR 0007 keeps resident.
`entities` and the record-level `componentVersions` map are gone: an entry
carries its own versions, and derived indices are rebuilt from the entries on
load rather than re-derived from whole rows.

**Replacing, not migrating.** `REPLICA_RECORD_FORMAT` is 8 and
`EBB_SCHEMA_VERSION` is 18 with a reset gate, so a saved full-row record and an
older database are discarded and the client replays the Action log. A record
that omits a row cannot restore it, because the record's log position already
passed that row's Actions; a record that omits a _value_ can, because the row
store has it.

- A **body is not in the snapshot**: a map-shaped component is named in
  `components` and its value is absent from `fields`. On the benchmark's
  10,000-page fixture its 100 body entries cost 25 KB, against 3.1 MB if the
  bodies were held.
- The snapshot is **larger** than the 9.1 MB full-row record for the same
  20,001 rows: written in the old shape those rows cost 9.1 MB and the row list
  costs 12.6 MB, because it states the edges (+1.6 MB), component names
  (+0.7 MB) and membership pairs (+0.4 MB) the old record rebuilt on load, and
  folds the old 1.0 MB record-level version map into per-entry stamps
  (0.8 MB). It is also what makes the entry the feed's unit (ADR 0004).
- **Plain data at the boundary.** `toWireReplicaRecord` / `adoptReplicaRecord`
  flatten a resident sharded map container to its wire record on save and adopt
  it back on load, so a record is a structured-clone payload on both sides.

`load` adopts entries as they stand, so a component named without a value stays
carried and non-resident. `toRecord` persists a row with pending optimistic
writes from its durable base, never from the composed view.
