import type { ActionLog } from "./action-log";
import type { EntityStore } from "./entity-store";
import type { CursorStore } from "./cursor-store";
import type { OutboxStore } from "./outbox-store";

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
 * - `reset()` — clears the action log, the entity store (including its applied
 *   position), and every group cursor; outbox entries are durable user data
 *   and survive a reset
 *
 * ## Concurrency
 * An adapter serializes `actions.append`, `actions.appendMany`, `actions.clear`
 * and `reset` per instance, as one step with the rows those Actions write and
 * the store's applied position (ADR 0010). A caller never orders them itself,
 * and they cannot interleave: an append cannot land its rows after a later
 * append's, and a reset cannot wipe the log under an append that then writes
 * rows the log never held (#1063).
 *
 * Reads are not queued, so a reader can still catch an append between its two
 * durable steps — the log entry is visible before the rows it writes, which is
 * the gap the writer's `readTail(appliedPosition)` repair exists for (#970).
 * Two instances writing the same database are a different problem: that is
 * ADR 0003's writer election, which this does not provide.
 */
export interface StorageAdapter {
  readonly actions: ActionLog;
  readonly entities: EntityStore;
  readonly cursors: CursorStore;
  readonly outbox: OutboxStore;
  reset(): Promise<void>;
}
