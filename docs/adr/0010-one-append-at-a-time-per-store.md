# 0010 — One append at a time per store

**Status:** accepted

`StorageAdapter.actions.append` appended to the Action log and then wrote the
rows as separate async steps with nothing ordering them, so two appends in
flight could leave a store whose rows contradict its log. This records #1063's
answer: an adapter brings one append's log entry and the rows it writes into the
store at a time, so within one store instance no write lands out of log order.

## Context

`StorageAdapter.actions.append` was three async steps: append to the Action log,
read the store's `appliedPosition`, write the components. Nothing sat between
them, so two appends in flight interleaved the log and the row store.

`delete` and `drop` are not HLC-guarded in `applyUpdate`, so a write that lands
late at a lower log position wins permanently. Measured on the memory adapter,
`append(delete@2)` delayed past `append(patch@3)` left `appliedPosition` at 3
with `deleted_hlc` at position 2's HLC — a tombstone the log contradicts. A
second interleaving, where the stale append reads `appliedPosition` after the
later one applied, is the same corruption, and there `appendWritePlanFor`
reports no position at all, so no watermark check inside the store could have
caught it.

The same race with `reset()` empties the log while the row store keeps a row and
a non-zero `appliedPosition`: rows the log never held, and a watermark that
claims they were applied, which a cold start then trusts because there is no
tail to replay (ADR 0009).

The race is reachable from the client, not hypothetical. `void backfill()` runs
unawaited alongside the SSE apply loop (client.ts:1979 after catch-up, :2442 on
a membership put), `catchUp()` is public, and the handshake's `resetSyncState()`
(:1049) can run with an append in flight. The SSE loop and catch-up's own loops
await each action, so only the `void`-fired and caller-driven paths race.

#1060's append repair covers failed or duplicate deliveries, not two successful
writers whose component writes race.

## Decision

1. Each adapter instance owns one write queue. `append`, `appendMany`, `clear`
   and `reset` are its members: one member runs at a time, in call order, and a
   member's rejection reaches its caller without wedging the queue. Reads
   (`readTail`, `lastPosition`, `getAll`, `getForEntity`, every `EntityStore`
   read) stay outside the queue — a read never waits behind a write.
2. `reset` is a member because a wipe is a write to the same two stores: a store
   emptied while an append's rows are still in flight resurrects them under a
   watermark that says they were applied.
3. The composition lives in one place. Both adapters hand `actionLog`,
   `entityStore` and the queue to a shared `createActions`; the two verbatim
   copies of the append pipeline, which is where the invariant has to hold, are
   deleted.
4. The durable store keeps no ordering logic. The Action log position and the
   rows it writes become one step by ordering, not by transaction, and
   `EntityStore` learns nothing about log positions it did not already know.
5. The invariant is per adapter instance, not per origin. ADR 0003's writer
   election remains what keeps two instances off one store; this queue is what
   keeps one writer's own appends in log order.

## Consequences

- No new public API and no type change.
- The append path still makes three durable steps — log write, `appliedPosition`
  read, row write — so a crash between them is still repaired by the writer's
  `readTail(appliedPosition)` pass from ADR 0009.
- A write that hangs now holds every later append behind it. That is accepted
  rather than timed out; a timeout that dropped a write would be the corruption
  this prevents.
- The extra `appliedPosition` read per append stays. Serialization removes the
  race on it, not the need for it: a crash between the two durable steps can
  still leave the log ahead of the store, and `appendWritePlanFor` reads the
  watermark to decide between replaying that gap and advancing past it. It
  disappears only when the tail repair moves behind the adapter and the
  watermark can be held in the queue's own closure.
- The client still writes the row store outside the queue, in two places: the
  cold-start tail repair calls `entities.writeComponents`, and
  `mirrorReplicaRows` calls `entities.set`. A queued append can still
  interleave with either; this ADR does not close that path, and the queue is
  not the seam that should swallow the whole `EntityStore`.
- Two tests force the interleaving and one covers rejection isolation, all in
  the shared adapter suite, so memory and IndexedDB cannot drift apart again.
  The ordering test asserts that no later append has written rows while one
  append holds the store — an assertion, not a race margin.

## Alternatives

- _A watermark guard in the store_: drop or reject a batch whose position is at
  or below `appliedPosition`. Rejected: the append plan legitimately re-applies
  at or below the watermark for an already-applied Action, which is #473's
  merge-on-redelivery and #1060's repair, and the second measured interleaving
  reports no position to guard on.
- _One transaction over the log append, the row writes and the watermark_:
  deferred, not rejected. It would make the steps crash-atomic, which the ADR
  0009 tail repair already covers for the writer, while this decision addresses
  concurrency, which a transaction only fixes if the plan's reads also run
  inside it. When it is taken it takes this shape: a write unit passed through
  `ActionLog.append` and `EntityStore.writeComponents` with the watermark and
  tail read inside one IndexedDB readwrite transaction. The memory adapter needs
  none of it, and the invariant must not come to depend on IndexedDB's
  transaction scheduling.
- _Serializing in the client instead of the adapter_: rejected. The invariant
  belongs to the store the two writers share, and the next caller — a second
  backfill, a seed, a repair — would reopen it.
- _Wrapping `EntityStore` in the queue_: rejected. A queued append calls
  `writeComponents`, so a queued store would wait on itself. The store needs a
  non-queued entry, and that is exactly the entry the client's repair path
  uses — the gap above, kept on purpose.

References: #1063, #473, #1060; ADR 0003, ADR 0009.
