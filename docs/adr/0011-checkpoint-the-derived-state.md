# 0011 — Checkpoint the derived state at a sealed GSN

**Status:** accepted

[#852](https://github.com/ebbjs/ebbjs/issues/852) proposed a durable
checkpoint of the five server derived structures to bound boot replay. Review
of that design found four implementation blockers: the checkpoint base could
exceed the durable GSN floor and let a later incarnation reuse a GSN below it;
claim release could race the asynchronous Writer-to-pool-to-executor handoff;
the node-fatal claimer and boot seeding did not fit the current supervision and
startup order; and compaction's exclusive section had no owner for the catalog
and deletion. This records the resolutions. The rest of the checkpoint
contract — image scope, the generations/catalog shape, the two-generation
retention ceiling, boot selection and fail-loud rules — remains #852.

## Context

A checkpoint image at base GSN `B` claims the derived state includes every
Action at or below `B`. A node-lifetime `GsnClaimer` can have a
`sealed_through` equal to a `max_claimed_gsn` higher than the highest durable
Action, because a claim whose commit failed before writing leaves permanent
GSN holes with no Action. If `B` is chosen above the durable floor and the node
is later restarted, the fresh claimer's seed must still keep new claims above
`B`, or a new Action can land below a retained generation's base and be missed
by every later boot.

The fence is only sound if release waits for proof that no executor can still
enter or finish a RocksDB NIF call. `CommitterPool` dispatch is asynchronous:
the Writer registers a claim and casts the batch to the pool; the pool later
chooses a worker and hands it the commit. The Writer can die after the cast but
before the pool binds a worker, so releasing a claim merely because its
registering owner died races a job the pool may still execute.

`EbbServer.Application` and `Storage.Supervisor` use `one_for_one` and
`rest_for_one`. A default child would be restarted beside live storage, while
`GsnClaimer` must live above `Storage.Supervisor` to outlive tree restarts —
which also means it starts before RocksDB opens and cannot seed itself.
`WatermarkTracker` starts after `SystemCache` in `Storage.Supervisor`, so
`SystemCache.init/1` cannot seed it directly.

Compaction deletes Actions and advances durable catalog marks while the
checkpoint builder reads Actions and swaps the catalog. A caller-held lease or
independent catalog writers leave room for deletion after the section that
validated the ceiling has ended.

## Decision

1. **Checkpoint bases are bounded by the durable GSN floor.** Define

   ```text
   durable_floor = max(RocksDB.get_max_gsn(), catalog.durable_high_water)
   ```

   `Checkpoint.Coordinator` builds a generation at `B` only when
   `sealed_through >= B >= cutoff` and `B <= durable_floor`. The catalog swap
   durably writes the new generation and
   `durable_high_water = max(durable_high_water, B)` in one atomic replace.
   Boot seeds the claimer and watermark from the same
   `max(Rocks max, catalog.durable_high_water)` floor. `ensure_ceiling` returns
   an explicit error when the requested ceiling exceeds the durable floor or
   cannot be sealed. This keeps every selected base at or below a GSN that has
   been durable, so a node restart cannot allocate below a retained
   generation's base without adding a second durable allocation field or
   creating new holes in the abandoned tail.

2. **One claimer serializes claim state, and the executor binds fail-closed.**
   `GsnClaimer` is the single serialized owner of every claim. A claim carries
   its reference, registering owner pid, dispatch target (`CommitterPool` or
   none for inline commits), and an executor pid once bound. Claim allocation,
   registration, handoff, binding, release, and `sealed_through` transitions
   happen through the claimer; `max_claimed_gsn` and `sealed_through` are
   published only after the transition so a reader cannot observe an allocated
   GSN without its pending claim.

   Binding happens in the executor immediately before the durable write:
   `Committer` calls `GsnClaimer.bind(claim_ref, self())` synchronously before
   `commit_now/4`, and the inline Writer binds itself before its commit. `bind`
   fails closed if the claim was already released or aborted; an executor must
   not call `write_batch` without a successful bind.

   A claim is released on an explicit abandon only while unbound and before
   dispatch can still deliver it; after an executor returns from the NIF
   (success, error, or raised); on executor `:DOWN`; or for an unbound claim
   when its dispatch target dies. A registering owner's death alone never
   releases a claim while a dispatch target or executor can still write.
   Timed-out or retired workers release only on `:DOWN`, because a kill cannot
   interrupt the NIF and `:DOWN` proves it returned. If the pool or Writer
   dies, the bound executor is waited out to `:DOWN`.

3. **The claimer is node-fatal through an explicit watchdog, and boot raises it
   in a fixed order.** `EbbServer.Application` starts `GsnClaimer` with
   `restart: :temporary` and a supervised watchdog before
   `Storage.Supervisor`. The watchdog monitors the claimer and halts the VM on
   `:DOWN`; it never restarts the claimer beside live storage. A
   `Storage.Supervisor` restart leaves the claimer alive.

   `GsnClaimer` starts empty. Once RocksDB is open and the catalog is read,
   `SystemCache.init/1` computes the durable floor and calls
   `GsnClaimer.raise_floor(durable_floor)` monotonically before using
   `sealed_through` for boot tail/hole replay and before returning.
   `WatermarkTracker.init/1` seeds from `GsnClaimer.max_claimed_gsn()` (or the
   published boot floor), and `Writer.init/1` reconciles the watermark up to
   `GsnClaimer.max_claimed_gsn()` before serving, replacing the current
   `GsnCounter` against `RocksDB.get_max_gsn()` reconcile. A storage-tree
   restart never lowers the claimer's high-water; an unresolved range inherited
   from a dead Writer remains below `sealed_through` until its executor is
   `:DOWN`, while the watermark may resolve it as abandoned on Writer death.
   The claimer name is injectable so storage tests can run a dedicated
   instance.

4. **`Checkpoint.Coordinator` owns the compaction transaction and catalog
   serialization.** After boot the coordinator is the sole writer of the
   mutable catalog; `Checkpoint.Store` provides fsync, rename, validation, and
   generation-file primitives without independent catalog mutation from other
   callers. `Coordinator.compact(cutoff, delete_fun, opts)` runs in the
   coordinator's exclusive section: it ensures the ceiling internally (building
   the generations needed to age the fallback, with every new base at or above
   the requested ceiling), validates retained generations as bootable before
   computing the boundary as the oldest retained bootable base, and returns an
   error with no deletion and no catalog change on a seal timeout, missing
   bootable generation, or ceiling above the durable floor. It then durably
   raises `action_floor` to the deletion boundary and `durable_high_water` to
   `max(current durable max, action_floor, existing)`, fsyncs the catalog, and
   only then invokes `delete_fun` under coordinator ownership (directly or in a
   linked/monitored worker) for `#123`'s deletion policy. Deletion never runs
   on a caller-held lease, and no Action above the boundary is deleted.
   `ensure_checkpoint(cutoff)` and `ensure_ceiling(ceiling)` keep explicit
   result and error contracts; callers use an infinite internal call or an
   async reference so a caller timeout cannot outlive a still-running
   compaction. Stopping after the catalog mark leaves extra Actions, which is
   safe; it never deletes an Action the boundary forbids.

5. **Checkpoint format v1 is frozen for this slice.** The format has one
   decoder and never migrates. A format mismatch invalidates a generation and
   follows the fallback/fail-loud rules. Once `action_floor > 0`, a format bump
   has no readable generation and would make the store unbootable unless it
   came with an explicit migration or rebuild path, so any post-compaction
   format change requires its own decision; until then v1 is the fixed format.

## Consequences

- The checkpoint never captures abandoned tail GSNs above the last durable
  Action; the state at those GSNs is identical to the state at the durable
  floor, and the boot floor keeps later claims above every retained base.
- Claims survive Writer, pool, and storage-tree restarts; node death loses the
  claim table, which is safe only because VM exit proves no NIF call remains.
- Executors bind before every durable write and fail closed if the claim is
  gone, so the fence cannot seal over a write that is still possible.
- `#123` keeps its compaction and SQLite policy in its own code; it no longer
  manages catalog ordering or holds a lease across deletion.
- A checkpoint at a base above the last durable Action is normalized down to
  the durable floor; if future work needs checkpoints beyond that floor it
  must add a durable allocation floor rather than widening this contract.
- A partial deletion after the catalog raise can leave extra Actions, but the
  retained generations still cover every required GSN and `action_floor` has
  already invalidated older cursors.
- Checkpoint format upgrades are an explicit migration decision, not a routine
  consequence of a version bump.

## Alternatives

- **Allow `B` up to `sealed_through` and add an allocation floor to the
  catalog.** Rejected for this slice: it adds a durable concept and permanently
  skips GSNs for no state difference, because the abandoned tail has no
  Actions. It remains the extension point if checkpoints beyond the last
  durable Action are ever needed.
- **Release a pending claim when its registering owner dies before binding.**
  Rejected: the batch may already be cast to `CommitterPool` and still bind
  and commit after the Writer dies.
- **Use a public ETS claim table with asynchronous monitors.** Rejected for the
  first implementation: claim allocation and registration can be observed
  separately by a seal, and monitor establishment races owner death. It may
  be revisited only after measurement shows the claimer process is a
  bottleneck and the protocol is proven atomic.
- **Rely on supervisor intensity or application stop instead of a watchdog.**
  Rejected: only VM exit proves no old executor remains inside a RocksDB NIF;
  application termination is not a sufficient proof.
- **A caller-held compaction lease, or concurrent checkpoint and compaction
  with catalog compare-and-swap.** Rejected for the first slice: the
  coordinator transaction is simpler and removes the lease-loss failure mode;
  concurrency can be introduced later if measurement shows the exclusive
  section blocks checkpoint cadence.

References: #852, #849, #1026, #123, #850, #1037, #1050; ADR 0003, ADR 0006.
