---
"@ebbjs/storage": minor
"@ebbjs/client": minor
---

Move value keeping into the replica's residency module (#972).

`leases.ts` / `LeaseTable` becomes `residency.ts` / `createResidency` (exported
as `createResidency` from `@ebbjs/storage/replica`). The module owns counted
holds, the absent / held / in-grace states, the single grace period, overlay
holds, generation guards and statistics, and invokes the drop effect.

- `Replica.acquire()` is now `Replica.hold()`, and `ReplicaStats.leases` is now
  `ReplicaStats.residency` with `held`, `inGrace`, `resident`, `timers`,
  `oldestInGraceMs` and per-component counts. Counted holds still share one
  value; leaf and `ebb/*` values never enter grace, and releasing their last
  hold discards the key without a timer.
- `storeOwned` is gone. A removable map value follows holds and grace whether a
  read installed it or an Action applied it, so a log-applied map body enters
  grace with no hold and leaves memory when that grace elapses. This closes the
  #957 gap without moving the row, the row index or the revision.
- An open optimistic overlay takes an overlay hold on the row's resident
  values; closing it (confirm or reject) re-evaluates the normal holds/grace
  rule. An Action applied into an overlaid row stays under the overlay hold until
  it closes.
- `remove(key)` marks a value absent while preserving outstanding holds;
  `reset()` on `load`, and per-row removal on `evict` / component `drop`, cancel
  grace timers immediately. Stale release handles and stale timers are no-ops.
- The read-model benchmark measures applied map bodies with a positive grace
  period and reports post-grace memory: the applied body values leave while the
  body rows stay.

`foldIntoBase` becomes `applyToBase`; repo-wide `fold*` renames outside the
replica files stay with #990.
