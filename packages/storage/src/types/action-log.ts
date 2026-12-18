import type { Action, Update } from "@ebbjs/core";

import type { VersionOf } from "./entity-store";

/**
 * One entry in the append-ordered action log.
 *
 * `position` is the log's own monotonic append cursor. It exists because
 * the server `gsn` is not a total log cursor: an Action can arrive once
 * per group (#473), `gsn: 0` is legal (#475 backfill), and a `gsn` cannot
 * distinguish "already applied to the persisted replica" from
 * "appended after it". The replica rebuilds from the durable row store at
 * `appliedPosition` and repairs `readTail(appliedPosition)`.
 */
export interface LoggedAction {
  /**
   * The merged Action. A repeated id (#473) reports the union of every
   * Update delivered for that id, not just this delivery's slice.
   */
  readonly action: Action;
  /** The log-local append cursor for this Action. Stable across re-delivery. */
  readonly position: number;
  /**
   * The Updates to apply. For `append`, only those not already logged for
   * this id — a repeated Action id (`#473`) can carry disjoint per-group
   * copies, and applying a whole re-delivered copy would re-apply an older
   * `put` and revert a newer `patch`. For `readTail`, every Update of the
   * merged Action.
   */
  readonly added: readonly Update[];
}

/** What an append applies besides the log entry itself. */
export interface AppendOptions {
  /**
   * The declared version of each written component. Passed through to the
   * durable component writes so the row's version stamps land in the same
   * call; omitted leaves existing stamps alone.
   */
  readonly versionOf?: VersionOf;
}

/**
 * ActionLog — the append-ordered, id-keyed source of truth.
 *
 * The replica's durable log. `append` returns the newly-added Updates and
 * the log-local position; `readTail` replays the entries after a watermark.
 * `getAll` / `getForEntity` remain for history and conflict diagnostics.
 *
 * ## Methods
 * - `append(action, options?)` — stores or merges an Action, returns the delta + position
 * - `appendMany(actions, options?)` — `append` for a batch, in one durable write
 * - `readTail(afterPosition)` — every entry with `position > afterPosition`, in order
 * - `lastPosition()` — the log's current append cursor
 * - `getAll()` — returns all merged Actions
 * - `getForEntity(entityId)` — returns all Actions affecting an entity, sorted by gsn
 * - `clear()` — removes all actions (used for reset)
 *
 * ## Concurrency
 * An adapter serializes `append`, `appendMany`, `clear` and its `reset` per
 * instance, as one step with the rows those Actions write and the store's
 * `appliedPosition` (ADR 0010). A caller never has to serialize them. On
 * IndexedDB an append's log entry, component writes and applied position share
 * one readwrite transaction; on memory the queue orders those steps without a
 * transaction, so a plain reader there can still catch an append and see the
 * log entry before the rows it writes — the gap ADR 0009's tail repair exists
 * for. Two instances writing the same database are a different problem: that
 * is ADR 0003's writer election, which this queue does not provide.
 */
export interface ActionLog {
  /**
   * Serialized per adapter instance with every other append, `clear` and
   * `reset`: the entry, its component writes and the applied position land as
   * one step, in this call's log order.
   */
  append(action: Action, options?: AppendOptions): Promise<LoggedAction>;
  /**
   * Append every Action in one durable write (one IndexedDB transaction), in
   * order, returning the same entries `append` would. A listing seed writes a
   * page this way: the page is the unit that must land whole or not at all
   * (#476). Serialized with every other append, `clear` and `reset` exactly as
   * `append` is.
   */
  appendMany(actions: readonly Action[], options?: AppendOptions): Promise<readonly LoggedAction[]>;
  readTail(afterPosition: number): Promise<readonly LoggedAction[]>;
  lastPosition(): Promise<number>;
  getAll(): Promise<readonly Action[]>;
  getForEntity(entityId: string): Promise<readonly Action[]>;
  clear(): Promise<void>;
}
