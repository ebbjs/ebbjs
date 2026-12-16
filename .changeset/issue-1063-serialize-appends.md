---
"@ebbjs/storage": minor
---

Serialize the storage adapters' write pipeline, so one append's log entry and
the rows it writes reach the store in log order (#1063).

`actions.append` was three async steps with nothing between them: append to the
Action log, read the store's `appliedPosition`, write the components. Two
appends in flight interleaved the log and the row store, and because `delete`
and `drop` are not HLC-guarded in `applyUpdate`, a write that landed late at a
lower log position won permanently. The row store then contradicted the log
while its `appliedPosition` said the log's tail was applied, so a cold start
had no tail to replay and kept the wrong rows.

Each adapter instance now owns one write queue. `actions.append`,
`actions.appendMany`, `actions.clear` and `reset` are its members: one runs at
a time, in call order, and a member's rejection reaches its caller without
wedging the queue. `reset` is a member because a store emptied while an
append's rows are still in flight resurrects them under a watermark that claims
they were applied. Reads stay outside the queue, so a read never waits behind a
write.

The append pipeline itself now lives in one place: both adapters hand their
stores and the queue to a shared `createActions`, deleting the two verbatim
copies this invariant had to hold in. No public type or signature changes; a
caller still does not serialize its own appends. The append path is still three
durable steps, so a crash between them is still repaired by the writer's
`readTail(appliedPosition)` pass.

Two of the new tests force the interleaving this fixes, on both adapters; a
third covers the queue's rejection isolation, which an unserialized adapter
also passes. The client still writes the row store outside the queue — the
cold-start tail repair and `mirrorReplicaRows` — so a queued append can still
interleave with those; they are follow-ups, named in ADR 0010's consequences.

Recorded in ADR 0010, with the rejected watermark guard (it would break the
re-apply-for-an-applied-Action repair), the deferred single-transaction append,
and the deferred `appliedPosition` read.
