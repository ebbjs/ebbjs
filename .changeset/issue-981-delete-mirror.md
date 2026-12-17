---
"@ebbjs/storage": minor
"@ebbjs/client": minor
---

Delete the optimistic entity-store mirror (#981).

`client.mirrorReplicaRows` wrote every unconfirmed local Action into
`storage.entities`, mixing pending state into the committed store, letting
other instances and readers observe unconfirmed writes through it, and adding a
durable async write per local Action that no read path needed. Optimistic
writes now live only in the replica overlay (`optimistic` / `discard`), and the
durable outbox is re-applied over the rebuilt committed replica on cold start.
The committed store is written only by `actions.append` / `writeComponents`.
`Replica.fullyResident` is removed with its last caller.

Local checks read the replica local view, falling back to the committed store
for evicted or out-of-scope rows: permission predicates, draft `read.entity`
(duplicate/drop/grant guard), the append-only log guard, and pre-sync conflict
`before` snapshots. Conflict `after` snapshots remain committed-store reads:
`after` is the committed row alone, never the client's converged state, so
another pending local Action on the same subject is absent from it and a
`before`/`after` diff can report a still-queued write as removed.
The IndexedDB schema bumps to 22 with a reset gate: a pre-v22 database can hold
unconfirmed mirrored rows with no log provenance, indistinguishable from
committed rows once the mirror is gone, so it is discarded at open: cached
rows, cursors, and any queued-but-unsent outbox Actions go with it.
