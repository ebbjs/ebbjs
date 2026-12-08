---
"@ebbjs/client": minor
"@ebbjs/storage": minor
---

The replica's residency timers take the host seam, so no timer on the client's path reaches a
global.

`ReplicaOptions` gained `timers` and `now`, and `createReplica` forwards them to the lease table
it builds — including the one a `load` replaces, which previously fell back to the host
silently. `SyncClient` passes its `Platform.timers` and `Platform.now` (#984) there, so one host
answer now covers every timer the client and its replica arm: the watchdog interval, each
released result's retention, the presence sweep and debounce, the flush retry, the replica-save
interval, the reconnect wait, and one grace period per released component value.

That last group is the largest timer population on the core path and it was outside the seam
until now. A host with no Node timers — a React Native app (#988), a test driving its own clock
— would have reached a global from inside the replica on its first release, after the client's
own modules had already been passed a seam.

`LeaseTimerHandle` is gone rather than widened. It was `ReturnType<typeof setTimeout>`, which
resolves to Node's `Timeout`, so a host whose `setTimeout` returns a number could not implement
`LeaseTimers` at all — the same defect the client's `Timers` had. The handle is now opaque
(`unknown`) at every position, and only the default implementation, which is the one that
really does run on Node, names a concrete handle. Nothing else about lease expiry changed: same
default TTL, same unref of a pending grace period, same ADR 0007 rule deciding what may leave.
