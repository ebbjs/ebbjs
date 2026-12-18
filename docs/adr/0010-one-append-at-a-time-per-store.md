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
   and `reset` are its members, with `readBase` (decision 6): one member runs at
   a time, in call order, and a member's rejection reaches its caller without
   wedging the queue. Plain reads (`readTail`, `lastPosition`, `getAll`,
   `getForEntity`, every `EntityStore` read) stay outside the queue, so they
   never wait behind a write; `readBase` is the one read-shaped member, because
   it repairs the tail.
2. `reset` is a member because a wipe is a write to the same two stores: a store
   emptied while an append's rows are still in flight resurrects them under a
   watermark that says they were applied.
3. The composition lives in one place. Both adapters hand `actionLog`,
   `entityStore` and the queue to a shared `createActions`; the two verbatim
   copies of the append pipeline, which is where the invariant has to hold, are
   deleted.
4. The durable store keeps no ordering logic. An append's Action log entry, its
   component rows and indices, applied position and any repair of a prior tail
   are one write unit: on IndexedDB one readwrite transaction over `actions`,
   `rows`, `components`, `relationships` and `sequence`, and on memory one
   queued step ordered by the queue rather than a transaction. `EntityStore`
   learns nothing about log positions it did not already know.
5. The invariant is per adapter instance, not per origin. ADR 0003's writer
   election remains what keeps two instances off one store; this queue is what
   keeps one writer's own appends in log order.
6. The writer's tail repair (ADR 0009) is a member of the same queue.
   `StorageAdapter.readBase` observes the applied position, the log head, the
   rebuilt rows and the tail in one member, and with `repair` lands the tail's
   component writes there. The client no longer composes those reads or calls
   `writeComponents`, so an append cannot land between the rebuild and the tail
   it ingests.
7. (#1069) Each queued append opens one write unit that owns the unit-scoped
   watermark and tail reads and passes through the Action log append and
   component writes. On IndexedDB those reads and writes run on one readwrite
   transaction over `actions`, `rows`, `components`, `relationships` and
   `sequence`; the memory adapter's unit has no scope, delegates the same
   operations to the bare stores, and the queue alone guarantees ordering.

## Consequences

- No existing signature changes. `readBase` and its options and result types
  are the one public addition; it lives on `StorageAdapter`, not `ActionLog`,
  because both raw logs are typed `ActionLog` and have no entity store.
- On IndexedDB an append is one durable transaction over the log, its rows and
  indices, the applied position and any prior-gap repair, so a crash cannot
  split those steps. On memory the queued member still performs them as ordered
  async steps; a failed component write can still leave the log ahead of the
  store, which the writer's `readTail(appliedPosition)` pass from ADR 0009
  repairs.
- A write that hangs now holds every later append behind it. That is accepted
  rather than timed out; a timeout that dropped a write would be the corruption
  this prevents. A hydration read holds the same queue through its rebuild, so
  a cold start or a scope restore can block queued appends for the length of a
  rebuild — the price of not letting an append land between the rebuild and the
  tail it ingests.
- The store remains the authority on its watermark. On IndexedDB the write
  unit reads `appliedPosition` on the append's own transaction, so the append
  no longer performs a separate read; on memory the unit's read is an in-memory
  call in the queued member. The store keeps accepting direct writes for
  adapter and test use, which is why a watermark cached in the queue could go
  stale.
- #981 deleted the client's last unqueued row-store write: `mirrorReplicaRows`,
  which called `entities.set`. No production path writes the row store outside
  the queue now. The store still accepts direct writes for adapter and test
  use; the adapter's append joins its component writes to the write unit's
  transaction on IndexedDB (#1069).
- The ordering test that forces one append to hold the store runs on the
  memory adapter, where it asserts that no later append has written rows while
  one append is held — an assertion, not a race margin. A timer gate cannot
  hold an IndexedDB transaction open, so IndexedDB's own adapter tests pin the
  transaction's store set, rollback and in-transaction watermark read instead.
  Rejection isolation is shared by the adapter suite: a failed append does not
  stall the one queued behind it. `readBase` has its own member tests, shared
  by both adapters: a rebuild held in flight leaves the append queued behind it
  unincluded in the base it returns, and an append cannot land while a non-empty
  tail repair is writing it.

## Alternatives

- _A watermark guard in the store_: drop or reject a batch whose position is at
  or below `appliedPosition`. Rejected: the append plan legitimately re-applies
  at or below the watermark for an already-applied Action, which is #473's
  merge-on-redelivery and #1060's repair, and the second measured interleaving
  reports no position to guard on.
- _One transaction over the log append, the row writes and the watermark_:
  taken by #1069. Each queued append opens one write unit; on IndexedDB it is
  one readwrite transaction over `actions`, `rows`, `components`,
  `relationships` and `sequence`, with the plan's watermark read and tail
  repair inside it. The memory adapter's unit has no transaction, and the
  ordering invariant stays with the queue rather than IndexedDB's transaction
  scheduling.
- _Serializing in the client instead of the adapter_: rejected. The invariant
  belongs to the store the two writers share, and the next caller — a second
  backfill, a seed, a repair — would reopen it.
- _Wrapping `EntityStore` in the queue_: rejected. A queued append calls
  `writeComponents`, so a queued store would wait on itself. The store keeps a
  non-queued entry for direct adapter and test writes; #981 deleted the client
  mirror path that used it, and no production path uses it now.
- _Leaving the tail repair in the client as separate reads_: rejected with the
  move to `readBase`. Composed by the client, the rebuild and the tail it
  ingests are two observations of a store another append can move between.

References: #1063, #1069, #981, #473, #1060; ADR 0003, ADR 0009.
