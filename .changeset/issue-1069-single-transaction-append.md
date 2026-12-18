---
"@ebbjs/storage": minor
---

Make the IndexedDB adapter's append one durable transaction and stop reading
`appliedPosition` as a separate step (#1069).

Each queued `actions.append` / `actions.appendMany` now opens one write unit and
runs the Action log append, the applied-position and tail reads, any prior-gap
tail repair, the component rows and indices and the applied-position advance
inside its scope. On IndexedDB the unit owns one readwrite transaction over
`actions`, `rows`, `components`, `relationships` and `sequence`, and reads the
watermark there rather than opening a separate read, so a crash or failure
rolls the whole append back instead of leaving the log ahead of the row store.
The memory adapter's write unit has no transaction: it delegates the same
operations to the bare stores, and the queue still orders its steps, so a
failed component write can still leave a tail for the writer's repair.

`createActions` no longer composes three durable steps per append: the request
opens one write unit, asks it for the watermark and tail, and passes it through
the stores' scoped operations. Existing public types and signatures are
unchanged; the write-unit parameters are internal to the adapters. IndexedDB
tests pin the transaction's store set, the append-time rollback and that the
watermark read stays inside the transaction. The shared adapter suite still
covers both adapters' concurrent append, clear/reset and hydration paths, with
the forced-ordering test on the memory adapter where transaction scheduling
cannot hide the queue's ordering.

Recorded in ADR 0010.
