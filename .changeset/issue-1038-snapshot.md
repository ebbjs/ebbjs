---
"@ebbjs/storage": minor
"@ebbjs/client": minor
---

Delete the persisted replica snapshot and rebuild the replica's row list from
the durable row store on cold start (#1038).

Per-component version stamps move onto the `rows` record and are supplied by
the client through `actions.append` / `appendMany` and `writeComponents` with
`{ versionOf }`. The `replica` and `replicaCursor` object stores, `ReplicaStore`,
`persistReplica`, the replica save options, and `REPLICA_RECORD_FORMAT` are
removed; `ReplicaRecord` remains a pure in-memory value over `RowEntry`.
`EntityStore.rebuildRows` rebuilds entries from rows, carried sets, version
stamps and adjacency, reading only leaf and `ebb/*` component values, and the
writer repairs only `readTail(appliedPosition)`. `ReplicaLoadReport` now reports
rows rebuilt, leaf components read and the tail repaired. Schema version is 21
(reset gates at 20 and 21), and ADR 0009 supersedes ADR 0008 §5.
