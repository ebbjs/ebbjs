---
"@ebbjs/storage": minor
"@ebbjs/client": minor
---

Repair the Action log's tail inside the store's write queue (#1063).

The writer's hydration composed the durable base out of separate reads and wrote
the log-ahead-of-store gap back itself: read `appliedPosition`, rebuild the rows
from the store, read the tail past the watermark, then `writeComponents` the
tail and advance the watermark. Each of those is an observation of a store
another append can move between, and the write was the last production caller
of `writeComponents` outside the adapter's write queue after #1067
(`mirrorReplicaRows` still calls `entities.set` directly).

`StorageAdapter.readBase` is that base as one queue member: the applied
position, the rebuilt rows, the log head and the tail, observed in one step, and
with `repair` the tail's component writes and watermark land in the same member.
A reader omits `repair` and gets the tail without writing it. The client's
`hydrateReplicaFromStore` calls it and no longer reads the watermark, rebuilds
rows, or calls `writeComponents` itself, so an append cannot land between the
rebuild and the tail it ingests.

`readBase` is on `StorageAdapter`, not `ActionLog`: both raw logs are typed
`ActionLog` and have no entity store. The append path still reads
`appliedPosition` once per append — the store stays the authority on its
watermark while `EntityStore.writeComponents` is callable outside the queue.

ADR 0010 records the decision and the remaining unqueued write
(`mirrorReplicaRows`).
