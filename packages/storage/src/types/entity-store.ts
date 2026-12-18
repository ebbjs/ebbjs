import type { Entity, FieldValue, Update } from "@ebbjs/core";

import type { RowEntry } from "../replica/row-index";

/** The declaration that gives a component its version stamp; absent means unstamped. */
export type VersionOf = (component: string) => number | undefined;

/** The envelope of one durable row: everything except its component values. */
export interface RowMeta {
  readonly id: string;
  readonly model: string;
  readonly exists: boolean;
  readonly created_hlc: string | null;
  readonly updated_hlc: string;
  readonly deleted_hlc: string | null;
  readonly last_gsn: number;
  /**
   * The declared version each carried component was written at, keyed by
   * component name. It lives on the row so a cold start can stamp the row
   * index without reading map-shaped component values; a missing stamp falls
   * back to the replica's declared version.
   */
  readonly versions: Readonly<Record<string, number>>;
}

/** One Update to write against the durable row store. */
export interface ComponentWrite {
  readonly update: Update;
  readonly gsn: number;
  readonly hlc: string;
}

/** What a batch of component writes applies besides its Updates. */
export interface WriteComponentsOptions {
  /**
   * The Action log position whose component writes this batch applies. The
   * store advances its durable `appliedPosition` to it in the same transaction
   * as the writes; omitted when the caller writes components outside the log.
   */
  readonly appliedPosition?: number;
  /**
   * The declared version of each written component. When supplied, a written
   * component is stamped in its row's `versions` map and a dropped component's
   * stamp is removed in the same transaction; omitted, existing stamps are left
   * alone (a newly written component stays unstamped).
   */
  readonly versionOf?: VersionOf;
}

/** What rebuilding the replica's row list from the durable store may read. */
export interface RebuildRowsOptions {
  /**
   * Whether a component's value may be read to build its row entry. Defaults
   * to every component. A map-shaped user component answers `false` so a cold
   * start never reads its value.
   */
  readonly readValue?: (component: string) => boolean;
}

/** The row list rebuilt from the durable store, and how much it read. */
export interface RebuiltRows {
  /** One entry per durable row, ascending by id. */
  readonly entries: readonly RowEntry[];
  /** Rows rebuilt (tombstones included). */
  readonly rows: number;
  /** Component values read to build the entries (leaf and `ebb/*` only on a cold start). */
  readonly leafComponentsRead: number;
}

/**
 * Lookup key for the relationship index: the accessor name (`as`),
 * the relationship type string, and the target entity id.
 */
export interface RelationshipIndexQuery {
  readonly as: string;
  readonly type: string;
  readonly targetId: string;
}

/** One live `ebb/membership` row read from the member entity side. */
export interface MembershipLink {
  /** The membership row id — the `subject_id` a delete names. */
  readonly membershipId: string;
  readonly groupId: string;
}

/**
 * EntityStore — durable per-component row store supporting get-by-ID and
 * query-by-model.
 *
 * The store is current at append: both adapters write an appended Action's
 * component Updates through `writeComponents` in the same call, and no read
 * replays the Action log. A durable `appliedPosition` records the highest log
 * position whose component writes have landed, so a caller can repair only the
 * log tail past it.
 *
 * ## Merge Semantics
 * - **create** — the row's existence, its model, and its creation time. It
 *   names no component, and it is the only write that makes a row exist; a
 *   duplicate create for a row the store already holds (or has tombstoned) is
 *   a no-op.
 * - **merge** — Last-Writer-Wins (LWW) at the component's field: higher HLC wins; tiebreak by lexicographic `update_id`
 * - **replace** — the component's field is set whole
 * - **drop** — the component's field is removed; the row survives
 * - **delete** — soft delete (sets `deleted_hlc`); the row retains its model
 *
 * A component write whose create the store has not seen materializes a
 * placeholder with `exists: false`; it never invents the row, so the base
 * backfill can supply the create.
 *
 * A field value is either a leaf merged by the LWW rule above, or a
 * `{ map }` of nested field values merged key by key under the same
 * rule. Map key sets are unioned, so a write to one key leaves its
 * siblings untouched; a leaf `value: null` is a tombstone retained for
 * late-apply and hidden by projection.
 *
 * ## Methods
 * - `get(id)` — the row composed from its envelope and component values
 * - `set(entity)` — directly sets an entity (bypasses the component path)
 * - `query(model)` — returns all rows of a model
 * - `queryByComponent(component)` — returns the live ids carrying that
 *   `<model>/<field>` component in ascending order
 * - `queryByRelationship({ as, type, targetId })` — returns the distinct
 *   source ids indexed under that triple in ascending order
 * - `queryByMembership(groupId)` — returns the distinct live member
 *   entity ids whose `ebb/membership` row points at the group, ascending
 * - `queryByMembershipEntity(entityId)` — returns the live membership
 *   rows of that member entity, ascending by group id
 * - `reset()` — clears all rows and resets the applied position to 0
 *
 * ## Per-component access
 * A row is stored as its envelope ([`RowMeta`]) plus one value per component
 * it carries. These reads answer from the indices or one component record
 * without loading the rest of the row, and they are read-only, so a reader can
 * call them against the shared store.
 * - `readComponent(id, component)` — one component's value, or `undefined`
 * - `rowMeta(id)` — the row envelope without values
 * - `componentsOf(id)` — the component names the row carries, without values
 * - `idsByModel(model)` — the ids filed under a model, without values
 * - `writeComponent(write)` — apply one Update, touching only its component
 *   (or the row envelope for `create`/`delete`)
 * - `writeComponents(writes, options?)` — apply a batch in one transaction and
 *   advance the applied position when `options.appliedPosition` is given
 * - `appliedPosition()` — the durable highest log position whose component
 *   writes have been applied
 * - `rebuildRows(options?)` — rebuild the replica's row entries from the rows,
 *   carried sets, version stamps and adjacency, reading only component values
 *   the caller allows
 *
 * Forward relationship traversal is not a store read: an edge is a key of its
 * source row's `ebb/link` component, so the caller reads the source row and
 * derives its targets with `linkTargets`.
 */
export interface EntityStore {
  get(id: string): Promise<Entity | null>;
  set(entity: Entity): Promise<void>;
  query(model: string): Promise<readonly Entity[]>;
  /**
   * Live rows currently carrying `component` (`<model>/<field>`), ascending by
   * id. Existence is the set of present fields on a row, so this is an index
   * read rather than a row filter; a tombstoned row's components are not
   * existence.
   */
  queryByComponent(component: string): Promise<readonly string[]>;
  /**
   * The distinct live sources of the edges under `(as, type, targetId)`,
   * ascending. The reverse adjacency direction; a source's own edges are a
   * component read of its row.
   */
  queryByRelationship(query: RelationshipIndexQuery): Promise<readonly string[]>;
  queryByMembership(groupId: string): Promise<readonly string[]>;
  queryByMembershipEntity(entityId: string): Promise<readonly MembershipLink[]>;
  reset(): Promise<void>;

  /**
   * One component's value on row `id`, without loading the row. `undefined`
   * when the row does not exist or does not carry the component.
   */
  readComponent(id: string, component: string): Promise<FieldValue | undefined>;
  /** The row envelope for `id`, or `null` when the row does not exist. No values. */
  rowMeta(id: string): Promise<RowMeta | null>;
  /**
   * The component names row `id` carries, ascending, read from the component
   * index without loading values. A tombstoned row keeps its carried names.
   */
  componentsOf(id: string): Promise<readonly string[]>;
  /**
   * The ids of rows filed under `model`, ascending, read from the model index
   * without loading any values. Tombstoned rows still exist and are included.
   */
  idsByModel(model: string): Promise<readonly string[]>;
  /**
   * Write one Update to the durable row store, touching only the component it
   * names (or the row envelope for `create`/`delete`). The model, component and
   * edge index moves land in the same transaction as the row write.
   */
  writeComponent(write: ComponentWrite): Promise<void>;
  /**
   * Write a batch of Updates in one transaction, in order. This is the durable
   * half of `ActionLog.append` / `appendMany`; when `options.appliedPosition`
   * names the appended log position, the durable applied position advances in
   * the same transaction, and when `options.versionOf` is supplied the written
   * components' version stamps land in the same transaction.
   *
   * Inside the adapter's append the log entry, the watermark read, this batch
   * and the applied position share one write unit (one IndexedDB transaction).
   * Calling this directly opens its own transaction and is not a serialization
   * point: it does not order itself against an in-flight `append`.
   */
  writeComponents(
    writes: readonly ComponentWrite[],
    options?: WriteComponentsOptions,
  ): Promise<void>;
  /**
   * The highest Action log position whose component writes this store has
   * applied. Reset clears it to 0.
   */
  appliedPosition(): Promise<number>;
  /**
   * Rebuild the replica's row list from the durable rows without replaying the
   * log: each row's envelope, carried set, version stamps, edges and membership,
   * reading only the component values `options.readValue` permits. A map-shaped
   * user component is named in the entry and its value is never read.
   */
  rebuildRows(options?: RebuildRowsOptions): Promise<RebuiltRows>;
}
