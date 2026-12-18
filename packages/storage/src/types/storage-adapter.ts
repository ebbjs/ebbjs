import type { ActionLog, LoggedAction } from "./action-log";
import type { EntityStore, VersionOf } from "./entity-store";
import type { CursorStore } from "./cursor-store";
import type { OutboxStore } from "./outbox-store";
import type { RowEntry } from "../replica/row-index";

/** What a base repair writes to the row store for each tail entry. */
export interface BaseRepairOptions {
  /** The declared version of each written component. */
  readonly versionOf?: VersionOf;
  /** The HLC for an Update whose Action carries none; called once per Update while repairing. */
  readonly hlc: () => string;
}

/** What reading the durable base may do beyond observing it. */
export interface ReadBaseOptions {
  /** Which components a rebuild may read. Defaults to every component. */
  readonly readValue?: (component: string) => boolean;
  /** When present, land the tail's component writes and advance the applied position. */
  readonly repair?: BaseRepairOptions;
}

/** The durable base observed in one queued step, with its log tail. */
export interface BaseRead {
  /** The store's applied position the rows were rebuilt at. */
  readonly appliedPosition: number;
  /** The log's head when the base was read (the replica's load revision). */
  readonly lastPosition: number;
  /** Rows rebuilt from the store at `appliedPosition`, ascending by id; tail entries are separate. */
  readonly entries: readonly RowEntry[];
  /** Rows rebuilt at `appliedPosition` (tombstones included). */
  readonly rows: number;
  /** Component values read to build the entries. */
  readonly leafComponentsRead: number;
  /** Entries past `appliedPosition`, in order; empty when the store is current. */
  readonly tail: readonly LoggedAction[];
}

/**
 * StorageAdapter — unified interface composing all storage components.
 *
 * Use `createMemoryAdapter()` from `@ebbjs/storage` to get a full
 * in-memory implementation.
 *
 * ## Composition
 * - `actions` — ActionLog for storing and querying actions
 * - `entities` — EntityStore for the durable per-component row store
 * - `cursors` — CursorStore for per-group GSN tracking
 * - `outbox` — OutboxStore for durable pending local Actions; a detected
 *   conflict is a status + payload on its outbox row, not a sibling store
 *
 * ## Cross-cutting Methods
 * - `readBase(options?)` — observes the durable base as one step: the applied
 *   position, the rebuilt rows, the log head and the tail past the applied
 *   position, landing the tail's component writes when `repair` is given
 * - `reset()` — clears the action log, the entity store (including its applied
 *   position), and every group cursor; outbox entries are durable user data
 *   and survive a reset
 *
 * ## Concurrency
 * An adapter serializes `actions.append`, `actions.appendMany`, `actions.clear`,
 * `reset` and `readBase` per instance (ADR 0010). An append, clear or reset is
 * one queued step with the rows those Actions write and the store's applied
 * position, so a caller never orders them itself and they cannot interleave:
 * an append cannot land its rows after a later append's, and a reset cannot
 * wipe the log under an append that then writes rows the log never held
 * (#1063). On IndexedDB one append's log entry, component rows and indices,
 * the applied position and any repair of a prior gap commit in one readwrite
 * transaction; the memory adapter's write unit has no transaction and the
 * queue orders those steps (#1069).
 *
 * `readBase` is a member because it observes the base and (for a writer)
 * repairs the tail's component writes; no queued append can land between the
 * rebuild and the tail it ingests. Other reads are not queued: on memory a
 * plain reader can still catch an append between its durable steps — the log
 * entry is visible before the rows it writes, which is the gap the writer's
 * `readTail(appliedPosition)` repair exists for (#970).
 * Two instances writing the same database are a different problem: that is
 * ADR 0003's writer election, which this does not provide.
 */
export interface StorageAdapter {
  readonly actions: ActionLog;
  readonly entities: EntityStore;
  readonly cursors: CursorStore;
  readonly outbox: OutboxStore;
  /**
   * The durable base as one queued step: the rows rebuilt from the store, the
   * watermark they sit at, the log head, and the tail past the watermark. With
   * `options.repair`, a writer lands the tail's component writes and advances
   * the applied position in the same member. An empty tail writes nothing.
   */
  readBase(options?: ReadBaseOptions): Promise<BaseRead>;
  reset(): Promise<void>;
}
