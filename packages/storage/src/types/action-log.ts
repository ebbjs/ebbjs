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
 */
export interface ActionLog {
  append(action: Action, options?: AppendOptions): Promise<LoggedAction>;
  /**
   * Append every Action in one durable write (one IndexedDB transaction), in
   * order, returning the same entries `append` would. A listing seed writes a
   * page this way: the page is the unit that must land whole or not at all
   * (#476).
   */
  appendMany(actions: readonly Action[], options?: AppendOptions): Promise<readonly LoggedAction[]>;
  readTail(afterPosition: number): Promise<readonly LoggedAction[]>;
  lastPosition(): Promise<number>;
  getAll(): Promise<readonly Action[]>;
  getForEntity(entityId: string): Promise<readonly Action[]>;
  clear(): Promise<void>;
}
