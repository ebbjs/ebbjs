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
 */
export interface StorageAdapter {
  readonly actions: ActionLog;
  readonly entities: EntityStore;
  readonly cursors: CursorStore;
  readonly outbox: OutboxStore;
  reset(): Promise<void>;
}
