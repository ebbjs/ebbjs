/**
 * Per-entity namespace mounted on `client.<entityName>`.
 *
 * `client.<entity>.query()` returns the same typed thenable chain
 * the relationship accessors consume — one chain, one projection. The
 * namespace is a thin layer over the client's `storage` adapter and
 * `replica`; a query lowers to a serializable value, is planned, and
 * executes synchronously over the replica (hydrated first).
 *
 * `client.<entity>.get(id)` returns the typed projection for a
 * single row with relationship accessors attached for every
 * declared relationship on the entity (forward-many,
 * forward-one, reverse). The accessor dispatch reuses the traversal
 * primitives in ./relationship.
 */

import {
  componentField,
  EBB_COMPONENTS,
  EBB_MODEL_NAME,
  fieldComponent,
  linkTargets,
  type EbbComponentKind,
  type Entity,
  type FieldValue,
  type Unset,
} from "@ebbjs/core";
import type { Replica, RowMeta, StorageAdapter } from "@ebbjs/storage/types";
import type { Static, TObject, TRecord, TSchema, TString } from "@sinclair/typebox/type";

import type {
  ModelDef,
  ModelRegistry,
  CreateShapeFields,
  RelationshipDef,
  Schema,
  ShapeFields,
} from "@ebbjs/schema";
import { GROUPS_ACCESSOR } from "@ebbjs/schema";
import type { AccessorKeyOf, AnyRelationshipDef, EntityNameOf, FieldsOf } from "./definition-types";
import {
  buildReplicaQueryBuilder,
  projectEntity,
  projectRow,
  projectedFieldValue,
  type JoinRecord,
  type JoinedRow,
  type MembershipJoin,
  type NoJoins,
  type QueryBuilder,
  type QueryContext,
  type QueryRow,
} from "./query-builder";
import { emptyQuery, type Predicate, type Query } from "./query";
import { componentRowView, type GrantFieldMap, type GroupFieldMap } from "./system-row";
import { planQuery } from "./query-plan";
import { createComponentViewExecutor, createReplicaExecutor, executePlan } from "./query-execute";
import type { QueryResults } from "./query-results";
import type { ComponentMigrations } from "./migrations";
import type { SubscriptionRegistry } from "./subscriptions";
import { selectionFieldKeys, type Selection } from "./selection";
import { recordResultRows } from "./traversal-counter";
import { entityFromMeta, MissingComponentError } from "@ebbjs/storage/replica";
import {
  type AdjacencyReader,
  forwardMany,
  forwardOne,
  membershipGroups,
  reverse as reverseTraversal,
} from "./relationship";

/**
 * Runtime shape of a single relationship accessor on a row. The
 * union covers every cardinality the relationship primitive
 * dispatches, and is the shape `buildRowAccessors` produces. The
 * static surface does not use this union — each `as` slot is typed
 * per cardinality via {@link RowAccessorRecord}.
 *
 * The forward-one branch accepts `Entity | null | undefined` —
 * `null` when no Relationship edge exists, `undefined` when the
 * edge exists but the target is missing, `Entity` when both
 * resolve.
 */
export type RowAccessor =
  | Promise<Entity | null | undefined>
  | QueryBuilder<Record<string, TSchema>>;

/** Empty per-`as` accessor record for entities with no relationships. */
type NoAccessors = Record<never, never>;

/** Which end of a relationship an accessor is derived from. */
type RelationshipEnd = "source" | "target";

/** The `ModelDef` on one end of a relationship. */
type EntityAt<R, TEnd extends RelationshipEnd> =
  R extends RelationshipDef<infer S, infer T, infer _A, infer _C>
    ? TEnd extends "source"
      ? S
      : T
    : never;

/** Accessor key contributed by a relationship whose `TEnd` entity is `TName`. */
type AccessorKeyAt<R, TEnd extends RelationshipEnd, TName extends string> =
  EntityNameOf<EntityAt<R, TEnd>> extends TName ? AccessorKeyOf<R> : never;

/**
 * Value type of one accessor slot. A forward-many relationship resolves
 * to a `QueryBuilder` over the other end's field map; a forward-one to
 * the resolved target or `null` / `undefined`; a reverse accessor (the
 * entity is the target) always to a `QueryBuilder`.
 */
type AccessorValueAt<R, TEnd extends RelationshipEnd> = TEnd extends "target"
  ? QueryBuilder<EntityFields<EntityAt<R, "source">>>
  : R extends RelationshipDef<infer _S, infer T, infer _A, infer C>
    ? [C] extends ["many"]
      ? QueryBuilder<EntityFields<T>>
      : Promise<Entity | null | undefined>
    : never;

type AccessorsAt<TRels, TEnd extends RelationshipEnd, TName extends string> = {
  [K in keyof TRels as AccessorKeyAt<TRels[K], TEnd, TName>]: AccessorValueAt<TRels[K], TEnd>;
};

/**
 * Built-in membership accessor carried by every projected row.
 * `doc.groups` is a forward-many {@link QueryBuilder} over the group value,
 * resolved from the row's `ebb/membership` rows. There is no built-in reverse
 * accessor in v1.
 */
export type MembershipAccessors = { readonly groups: QueryBuilder<GroupFieldMap> };

/**
 * Per-`as` accessor record for the entity named `TName`, derived from
 * the schema's relationship map. Forward relationships (entity is the
 * source) contribute a `QueryBuilder` or `Promise` per their
 * cardinality; reverse relationships (entity is the target)
 * contribute a `QueryBuilder` over the source's field map. Entity
 * names and accessor names stay literal through
 * `defineModel` / `defineRelationship`, so keys land exactly once.
 *
 * A reverse accessor shadows a forward accessor on the same `as` key
 * (a self-referential relationship, say), mirroring the runtime's
 * forward-then-reverse attach order.
 *
 * `TRels` is `undefined` for schemas declared without relationships;
 * those entities carry an empty record.
 */
export type RowAccessorRecord<TRels, TName extends string> = [TRels] extends [undefined]
  ? NoAccessors
  : TRels extends Record<string, AnyRelationshipDef>
    ? Omit<AccessorsAt<TRels, "source", TName>, keyof AccessorsAt<TRels, "target", TName>> &
        AccessorsAt<TRels, "target", TName>
    : NoAccessors;

/**
 * Static value of an entity's fields: the read shape of its rows.
 */
export type WireStatic<TFields extends Record<string, TSchema>> = Static<
  TObject<ShapeFields<TFields>>
>;

/**
 * Static value a create accepts: a defaulted field may be omitted (the
 * default fills it), a field without one is required. The inverse of
 * {@link WireStatic}, which is the read type.
 */
export type WireCreateStatic<TFields extends Record<string, TSchema>> = Static<
  TObject<CreateShapeFields<TFields>>
>;

/**
 * The value shape of an entity's fields: what a draft `create` takes
 * (before relationship pointers) and what `update` patches, keyed by field
 * name. Names the type an app's patch object would otherwise restate by
 * hand, so a schema change flows through:
 *
 * ```ts
 * type IssuePatch = Partial<EntityValues<typeof issue>>;
 * ```
 */
export type EntityValues<TEntityDef> = WireStatic<EntityFields<TEntityDef>>;

/**
 * What an update patch accepts: each field's value, or `unset` to clear that
 * field. `unset` is a value-shaped marker, not row data; it compiles to a
 * tombstone ("present, no value"), which is a different write from detaching
 * the component — use a draft `drop` for that.
 */
export type EntityPatch<TFields extends Record<string, TSchema>> = Partial<{
  [K in keyof TFields]: PatchValue<TFields[K]>;
}>;

/**
 * One field's patch value: the declared value or `unset`.
 *
 * `unset` clears the position: it writes a tombstone, so the component is
 * still present and a reader projects no value. It does **not** drop the
 * component — that is the draft namespace's `drop`, which removes the
 * component from the row. For a map field each entry may be `unset` on its
 * own, so one key can be cleared without touching its siblings.
 */
export type PatchValue<T extends TSchema> =
  T extends TRecord<TString, infer V>
    ? Record<string, Static<V> | Unset> | Unset
    : Static<T> | Unset;

/**
 * Row with attached relationship accessors. The projected TypeBox
 * shape (the entity's field map) is the base; the per-`as` accessor
 * record derived from the schema's relationship map is intersected
 * on top, so each declared relationship key carries the value type
 * its cardinality implies:
 *
 * - forward-many → `QueryBuilder<TargetFields>`
 * - forward-one → `Promise<Entity | null | undefined>`
 * - reverse → `QueryBuilder<SourceFields>`
 *
 * Accessor keys win over same-named fields (the runtime overwrites
 * the projected value with the accessor), which is what
 * `Omit<...> & TAccessors` expresses. Keys declared on neither the
 * field map nor the relationship map (`row.bogus`) stay a compile
 * error.
 *
 * @internal The async row accessors are not part of the public read
 * surface. Collection reads go through `client.<entity>.query()` and
 * `useQuery`; the engine keeps these accessors for internal callers.
 *
 * `TAccessors` defaults to an empty record so erased usages
 * (`EntityWithAccessors<TFields>`) surface only the projected
 * fields.
 */
export type EntityWithAccessors<
  TFields extends Record<string, TSchema>,
  TAccessors extends object = NoAccessors,
> = Omit<WireStatic<TFields>, keyof TAccessors> & TAccessors;

/**
 * Projection snapshot over a field map. Kept separate from
 * {@link EntitySnapshot} so the internal projection helpers can name the
 * shape's own field map directly.
 */
export type EntitySnapshotOf<TWire extends Record<string, TSchema>> = Static<
  TObject<ShapeFields<TWire>>
> & {
  readonly id: string;
  readonly entity: Entity;
};

/**
 * Per-entity snapshot for reactive subscribe. Path C pins this
 * shape (#161's design comment): the projected row fields plus
 * an `id` and an `entity` escape hatch so subscribers can pull
 * the wire envelope (`deleted_hlc`, HLC timestamps, etc.) without
 * losing the strict per-field typing.
 *
 * `client.<entity>.get(id)`'s row carries `subscribe(cb)`, which
 * reports this shape as an {@link EntityEvent} `snapshot` on every
 * materialization of the row. The snapshot is data, not a handle:
 * relationship accessors are async and stay on the row, not in the
 * snapshot. Because an accessor-only change leaves the projected fields
 * identical, a consumer that suppresses no-op snapshots uses the row's
 * `subscribeAccessors` to force a re-read.
 */
export type EntitySnapshot<TFields extends Record<string, TSchema>> = EntitySnapshotOf<TFields>;

/**
 * What a row subscription reports. A `snapshot` is the row's current
 * projection — a tombstone included, because a delete is still a row. An
 * `unloaded` names the component whose lease was released (`component` set),
 * or the row leaving the replica entirely (`component` absent). An unselected
 * component leaving is not an unload: the subscription never held it.
 */
export type EntityEvent<TFields extends Record<string, TSchema>> =
  | {
      readonly type: "snapshot";
      readonly id: string;
      readonly row: EntitySnapshot<TFields>;
    }
  | {
      readonly type: "unloaded";
      readonly id: string;
      /** The released component; absent when the row left the replica. */
      readonly component?: string;
    };

/**
 * Row returned by `client.<entity>.get(id)`, the public single-row read beside
 * `client.<entity>.query()`. A selection narrows the projection and the
 * components the read leases; without one the read returns every component the
 * stored row carries.
 *
 * `id` is the entity's addressing key, not a wire-envelope passthrough:
 * `data` / `type` / HLC stamps stay off the row. The injected `id`
 * always wins — over both a field named `id` and a relationship
 * accessor named `id`.
 *
 * `subscribe` fires a snapshot on every materialization of the row the
 * read leased, and never on subscribe itself: `get(id)` already
 * materialized before the listener attaches. Emits for a wrong-type row
 * are skipped, mirroring `get`'s own type guard. The trigger is the
 * replica's change listener, not the storage adapter's write path.
 */
export type EntityRow<
  TFields extends Record<string, TSchema>,
  TAccessors extends object = NoAccessors,
> = Omit<EntityWithAccessors<TFields, TAccessors>, "id"> & {
  readonly id: string;
  subscribe(cb: (event: EntityEvent<TFields>) => void): () => void;
  /**
   * Subscribe to a change in one of the row's relationship / membership
   * accessors. The row's own fields are usually unchanged, so a consumer
   * must re-read the row rather than diff its projected fields.
   */
  subscribeAccessors(cb: () => void): () => void;
};

/**
 * A `get` row narrowed by a selection: exactly the selected fields as data,
 * with the same handle and accessors. `groupIds` is not on a single-row read;
 * it is a query-row structural key.
 */
export type SelectedEntityRow<
  TFields extends Record<string, TSchema>,
  TAccessors extends object,
  TSelection,
> = EntityRow<Pick<TFields, Extract<keyof TSelection, keyof TFields>>, TAccessors>;

/**
 * Filter shape for `client.<entity>.subscribe(filter, cb)`.
 * Field-name → equality-value. Path C pins this exact shape (see
 * the design comment on #161).
 */
export type QueryFilter<TFields extends Record<string, TSchema>> = {
  [K in keyof TFields]?: Static<TFields[K]> | null;
};

/**
 * Snapshot passed to a collection subscribe listener on each fired event.
 * Carries the typed projected row snapshots, the active filter, and
 * a count. Each row in `entities` is an `EntitySnapshot<TFields>`
 * so consumers can read the per-field projection AND the wire
 * envelope (`row.id`, `row.entity`) from the same shape.
 */
export type CollectionSnapshot<TFields extends Record<string, TSchema>> = {
  readonly entities: readonly EntitySnapshot<TFields>[];
  readonly filter: QueryFilter<TFields>;
  readonly count: number;
};

/**
 * Mount surface for one entity. `query()` returns a fresh
 * QueryBuilder over the entity's projected field map; awaiting it
 * resolves to the typed rows. `get(id, { select })` is the public
 * single-row read: the replica serves a row it holds, the entity
 * store serves one it does not, and the row carries relationship
 * accessors plus the per-entity `subscribe(cb)` for every declared
 * relationship on the entity.
 *
 * `subscribe(filter, cb)` registers a reactive listener on the
 * engine's results view. The callback fires whenever the set of
 * matching entity ids changes, so a field edit on a row that
 * already matches is not a collection change. Each fire carries a
 * typed `CollectionSnapshot` of the current matching set.
 *
 * `client.<entity>` is read-only: every write goes through
 * `defineAction` and the draft surface in `./drafts`.
 *
 * `TAccessors` is the per-`as` accessor record derived from the
 * schema's relationship map (see {@link RowAccessorRecord}). It is
 * threaded through `get(id)`'s {@link EntityRow} so each declared
 * relationship key carries its cardinality-specific value type.
 */
export interface EntityNamespace<
  TFields extends Record<string, TSchema>,
  TAccessors extends object = NoAccessors,
  TJoins extends object = NoJoins,
> {
  /** The public read root: a typed chain over the entity's fields and joins. */
  query(): QueryBuilder<TFields, TJoins, NoJoins, QueryRow<TFields>>;
  /**
   * Single-row read with relationship accessors attached. The public row read
   * beside {@link EntityNamespace.query}: a selection narrows both the
   * projection and the components the read leases, and is required to narrow:
   * without one the read returns every component the stored row carries.
   */
  get<TSelection extends Selection<TFields>>(
    id: string,
    options: { readonly select: TSelection },
  ): Promise<SelectedEntityRow<TFields, TAccessors, TSelection> | null>;
  get(id: string): Promise<EntityRow<TFields, TAccessors> | null>;
  /**
   * Reactive subscribe on the matching set. Returns an
   * unsubscribe function. The callback fires when the matching id
   * set changes, not on every storage write; the retained result is
   * the id list, so a field edit on an already-matching row is a
   * no-op. The trigger is the replica's change listener via the
   * client's results view (#512).
   *
   * @internal Query results are the public reactive read; this
   * collection signal stays internal / undocumented.
   */
  subscribe(
    filter: QueryFilter<TFields>,
    cb: (snapshot: CollectionSnapshot<TFields>) => void,
  ): () => void;
}

/**
 * Map a single entity definition to its field map. `ModelDef<TFields>`
 * carries `TFields` directly, so this is just `infer F`.
 */
export type EntityFields<D> = FieldsOf<D>;

/**
 * `client.group`: the read-only namespace over the rows carrying `ebb/group`.
 * The namespace projects the component's value, so a group reads as
 * `{id, name, apps}`.
 */
export type GroupNamespace = EntityNamespace<GroupFieldMap, MembershipAccessors>;

/** `client.membership`: the read-only namespace over rows carrying `ebb/grant`. */
export type MembershipNamespace = EntityNamespace<GrantFieldMap, MembershipAccessors>;

/** The system-entity namespaces every schema-bound client carries. */
export type SystemNamespaces = {
  readonly group: GroupNamespace;
  readonly membership: MembershipNamespace;
};

/**
 * Conditional typed-surface a `SyncClient` grows when constructed
 * with a `Schema`. Each schema-entity name becomes a property whose
 * value is an `EntityNamespace` over that entity's field map.
 *
 * `S extends Schema<infer TEntities, infer TRels>` distributes over
 * the generics so each entity gets its own field map and its own
 * per-`as` accessor record. A relationship's literal source/target
 * names and `as` key flow through `defineModel` /
 * `defineRelationship`, so the walker matches relationships to the
 * entity by name without recursing through the entity map. Clients
 * without a schema see no extra properties.
 */
export type EntityNamespaces<S> =
  S extends Schema<infer TEntities, infer TRels>
    ? {
        [K in keyof TEntities & string]: EntityNamespace<
          EntityFields<TEntities[K]>,
          RowAccessorRecord<TRels, EntityNameOf<TEntities[K]>> & MembershipAccessors,
          JoinRecord<TRels, EntityNameOf<TEntities[K]>> & MembershipJoin
        >;
      } & SystemNamespaces
    : NoAccessors;

/**
 * The read root `useQuery` hands its callback: every entity namespace
 * narrowed to its `query()` method. It is the client's own namespaces
 * object at runtime, so `q.issue.query` and `client.issue.query` are the
 * same method and hook and imperative callers cannot drift. Mutations stay
 * off `q` — write through `useClient()`.
 */
export type QueryRoot<S> = {
  readonly [K in keyof EntityNamespaces<S>]: EntityNamespaces<S>[K] extends {
    readonly query: infer TQuery;
  }
    ? { readonly query: TQuery }
    : never;
};

/** The schema's entity map; `never` for a value that is not a schema. */
type SchemaEntities<S> = S extends Schema<infer TEntities, infer _TRels> ? TEntities : never;

/** The schema's relationship map, or `undefined` when it declares none. */
type SchemaRelationships<S> = S extends Schema<infer _TEntities, infer TRels> ? TRels : undefined;

/** The fields of the schema entity named `TName`. */
type FieldsFor<S, TName extends keyof SchemaEntities<S> & string> = EntityFields<
  SchemaEntities<S>[TName]
>;

/** The joins a query over `TName` exposes: its relationships plus `groups`. */
type JoinsFor<S, TName extends string> = JoinRecord<SchemaRelationships<S>, TName> & MembershipJoin;

/**
 * The row a replica-backed query over one schema entity resolves to.
 *
 * `TJoinKeys` names the `with(...)` joins to project, so a view can share
 * the exact row shape its query returns without restating the query
 * builder's type arguments:
 *
 * ```ts
 * type IssueRow = QueryRowOf<Schema, "issue", "assignee">;
 * const issues = await client.issue.query().with({ assignee: true });
 * ```
 *
 * A join key comes from the schema's relationship map (or the built-in
 * `groups` join); selecting a key the entity does not expose is a
 * compile error.
 */
export type QueryRowOf<
  S,
  TName extends keyof SchemaEntities<S> & string,
  TJoinKeys extends keyof JoinsFor<S, TName> & string = never,
> = JoinedRow<
  FieldsFor<S, TName>,
  Pick<JoinsFor<S, TName>, TJoinKeys>,
  QueryRow<FieldsFor<S, TName>>
>;

/**
 * The replica binding the namespace reads adjacency through. The
 * client supplies its live {@link Replica} plus a memoized hydration
 * thunk, so the namespace can bring the replica up to date before the
 * first accessor read without importing the client (avoiding the
 * `client → namespace → client` cycle).
 */
export interface ReplicaAccess {
  readonly replica: Replica;
  /** The reactive results view every chain and collection subscribe shares. */
  readonly results: QueryResults;
  /** The registry every row subscription is mounted on. */
  readonly subscriptions: SubscriptionRegistry;
  /** Whether the replica is hydrated, so a query can run synchronously. */
  hydrated(): boolean;
  hydrate(): Promise<void>;
}

/**
 * Wrap the replica's synchronous adjacency reads in the async
 * {@link AdjacencyReader} the traversal helpers consume. The replica is
 * the materialized read path after #496, so its indices replace the
 * storage adapter's async index reads.
 */
function replicaAdjacency(access: ReplicaAccess): AdjacencyReader {
  return {
    forwardTargets: async (sourceId, as, type) =>
      access.replica.relationships({ as, type, sourceId }),
    reverseSourceIds: async (query) =>
      access.replica.relationships({ as: query.as, type: query.type, targetId: query.targetId }),
    membershipsOf: async (entityId) => access.replica.membershipLinks(entityId),
  };
}

/**
 * Build the runtime accessor record for a single row. Walks the
 * registry for relationships where the entity is the source (forward)
 * or the target (reverse) and dispatches per cardinality:
 *
 * - forward-many → `QueryBuilder<TargetFields>` (thenable to
 *   `readonly TargetShape[]`). The edge set is keyed on the source row's
 *   `ebb/link` component, not on the source's data fields.
 * - forward-one → `Promise<Entity | null | undefined>`. Distinguishes
 *   "no live edge" (null), "edge exists but target missing"
 *   (undefined), and "edge + target both resolve" (Entity).
 * - reverse → `QueryBuilder<SourceFields>` (thenable).
 *
 * Forward accessors are looked up via
 * `getRelationshipsForSource(entityName)`; reverse accessors via
 * `getRelationshipsForTarget`. The `as` name is the accessor key
 * for both directions — a relationship declared with `as: "x"` is
 * reachable as `<source>.x` (forward) and `<target>.x` (reverse).
 *
 * The accessor functions close over `storage` and resolve ids
 * lazily; awaiting them hits the cache on demand.
 */
function buildRowAccessors(
  entityName: string,
  sourceId: string,
  storage: StorageAdapter,
  registry: ModelRegistry,
  migrations?: ComponentMigrations,
  replica?: ReplicaAccess,
): Record<string, RowAccessor> {
  const out: Record<string, RowAccessor> = {};
  const readLocalEntity = (id: string): Promise<Entity | null> => storage.entities.get(id);
  // Traversals read the adjacency index rather than scanning the
  // `relationship` / `membership` type, so their cost tracks the
  // source row's degree. The replica owns the index once supplied;
  // otherwise the storage adapter's async index stays the default.
  const adjacency: AdjacencyReader =
    replica !== undefined
      ? replicaAdjacency(replica)
      : {
          forwardTargets: async (sourceId, as, type) => {
            const row = await storage.entities.get(sourceId);
            return row === null || row.deleted_hlc !== null ? [] : linkTargets(row, as, type);
          },
          reverseSourceIds: (query) => storage.entities.queryByRelationship(query),
          membershipsOf: (entityId) => storage.entities.queryByMembershipEntity(entityId),
        };

  // Forward accessors — relationships where this entity is the source.
  for (const rel of registry.getRelationshipsForSource(entityName)) {
    const targetName = rel.target.name;
    const field = rel.as;
    const relType = rel.type;
    const targetShape = registry.get(targetName)?.shape;
    if (rel.sourceCardinality === "many") {
      // Defensive: `defineSchema` rejects an unregistered target, so a
      // schema-built registry always carries the shape.
      if (targetShape === undefined) continue;
      out[field] = forwardMany(
        readLocalEntity,
        adjacency,
        sourceId,
        entityName,
        targetName,
        targetShape,
        field,
        relType,
        migrations,
      );
      continue;
    }
    out[field] = forwardOne(readLocalEntity, adjacency, sourceId, entityName, field, relType);
  }

  // Reverse accessors — relationships where this entity is the target.
  for (const rel of registry.getRelationshipsForTarget(entityName)) {
    const sourceName = rel.source.name;
    const field = rel.as;
    const relType = rel.type;
    const sourceShape = registry.get(sourceName)?.shape;
    // Defensive: `defineSchema` rejects an unregistered source.
    if (sourceShape === undefined) continue;
    out[field] = reverseTraversal(
      readLocalEntity,
      adjacency,
      sourceId,
      sourceName,
      sourceShape,
      field,
      relType,
      migrations,
    );
  }

  // Built-in membership accessor — reads the row's `ebb/membership` rows and
  // projects their group targets. Present on every row regardless of declared
  // relationships.
  const groupShape = registry.componentOf(EBB_MODEL_NAME, EBB_COMPONENTS.group)?.shape;
  // Defensive: `ebb/group` is always registered.
  if (groupShape !== undefined) {
    out[GROUPS_ACCESSOR] = membershipGroups(
      readLocalEntity,
      adjacency,
      sourceId,
      EBB_MODEL_NAME,
      groupShape as TObject<Record<string, TSchema>>,
      migrations,
    );
  }

  return out;
}

/**
 * Lower a collection filter to a query over the source type. `subscribe`'s
 * filter shape is field equality only, so every entry is one field predicate
 * in a single AND-group (an empty filter is the unfiltered type scan).
 */
const queryForFilter = <TFields extends Record<string, TSchema>>(
  entityName: string,
  filter: QueryFilter<TFields>,
  view?: EbbComponentKind,
): Query => {
  const predicates: Predicate[] = [];
  for (const [field, value] of Object.entries(filter)) {
    predicates.push({ kind: "field", field, value });
  }
  return {
    ...emptyQuery(entityName, view === undefined ? undefined : [EBB_COMPONENTS[view]]),
    groups: predicates.length === 0 ? [] : [predicates],
  };
};

/** The row a value namespace reads: the component's value view, or nothing. */
const visibleRow = (row: Entity, view?: EbbComponentKind): Entity | null =>
  view === undefined ? row : componentRowView(row, view);

/**
 * Project a materialized entity into the subscribe snapshot shape:
 * the typed field projection plus the `id` and `entity` escape
 * hatches. Shared by the per-collection and per-entity subscribe
 * paths so the snapshot shape has one definition.
 */
const toEntitySnapshot = <TWire extends Record<string, TSchema>>(
  entity: Entity,
  shape: TObject<TWire>,
  migrations?: ComponentMigrations,
  fields?: readonly string[] | null,
): EntitySnapshotOf<TWire> => ({
  ...projectEntity(entity, shape, migrations, fields),
  id: entity.id,
  entity,
});

/**
 * Mount a row subscription for `id` on the registry. A namespace built without
 * a replica binding has no trigger, so the returned unsubscribe is a no-op. The
 * subscription claims the selected components until it is released.
 *
 * A snapshot is the current projection, a tombstone included. An `unloaded`
 * names a component the read leased that the replica released, or the row
 * itself when it left the replica; a wrong-type row is skipped rather than
 * reported.
 */
const subscribeToEntity = <TWire extends Record<string, TSchema>>(
  access: ReplicaAccess | null,
  entityName: string,
  id: string,
  shape: TObject<TWire>,
  cb: (event: EntityEvent<TWire>) => void,
  migrations?: ComponentMigrations,
  view?: EbbComponentKind,
  fields?: readonly string[] | null,
  components?: readonly string[] | null,
): (() => void) => {
  if (access === null) return () => {};
  const fire = (released: readonly string[]): void => {
    const row = access.replica.get(id);
    if (row === undefined) {
      cb({ type: "unloaded", id });
      return;
    }
    // One row re-read is what a row subscription costs per change (#942).
    recordResultRows(1);
    if (row.model !== entityName) return;
    const visible = visibleRow(row, view);
    if (visible === null) {
      // The row is here but the component a value view projects is not: that
      // is a component release, not the row leaving.
      if (view !== undefined) cb({ type: "unloaded", id, component: EBB_COMPONENTS[view] });
      return;
    }
    if (released.length > 0) {
      for (const component of released) cb({ type: "unloaded", id, component });
      return;
    }
    // SAFETY: the view is the same row with the component's value as its
    // fields, which is the shape `shape` projects.
    cb({ type: "snapshot", id, row: toEntitySnapshot(visible, shape, migrations, fields) });
  };
  // One row subscription wakes on a content change and on an accessor
  // (relationship / membership) change alike, so `subscribe` needs a single
  // registration: the registry keeps one entry per row for both.
  return mountRowSubscription(access, id, fire, components ?? undefined);
};

/**
 * Mount the accessor listener for `id`. It is the same row subscription
 * `subscribe` uses, so the row's components are claimed once for both.
 */
const subscribeToAccessors = (
  access: ReplicaAccess | null,
  id: string,
  cb: () => void,
): (() => void) => (access === null ? () => {} : mountRowSubscription(access, id, cb));

/** Open the row entry and attach one listener; the detach releases the share. */
const mountRowSubscription = (
  access: ReplicaAccess,
  id: string,
  listener: (released: readonly string[]) => void,
  components?: readonly string[],
): (() => void) => {
  const subscription = access.subscriptions.open({ kind: "row", row: id, components });
  const detach = subscription.onChange((_changes, _revision, released) => listener(released));
  return () => {
    detach();
    subscription.release();
  };
};

/**
 * Capabilities the read path consults. The client supplies this at
 * construction time so the namespace stays free of the cyclic
 * `client → namespace → client` reference. Writes do not run through
 * here: they live on the action runtime's own capability in `./drafts`.
 */
export interface ReadCapability {
  readonly registry: ModelRegistry;
  /** Read migrations for stored component versions, when the schema declares any. */
  readonly migrations?: ComponentMigrations;
}

/**
 * Build a namespace for one entity. The namespace's `query()` returns
 * a replica-backed QueryBuilder: the chain lowers to a serializable
 * query, is planned, and executes synchronously over the client's
 * replica.
 *
 * `shape` is the entity's TypeBox object schema (the projection
 * source); the builder reads it at materialization time to drive
 * the per-field lookup. `read` supplies the registry the row's
 * relationship accessors resolve against.
 *
 * `view` names the platform component a *value* namespace reads: the rows are
 * `ebb` rows and `shape` is the component's value shape (see `system-row.ts`).
 */
export function createEntityNamespace<
  TFields extends Record<string, TSchema>,
  TAccessors extends object = NoAccessors,
  TJoins extends object = NoJoins,
>(
  entityName: string,
  shape: TObject<ShapeFields<TFields>>,
  storage: StorageAdapter,
  read: ReadCapability,
  replica?: ReplicaAccess,
  view?: EbbComponentKind,
): EntityNamespace<TFields, TAccessors, TJoins> {
  const registry = read.registry;

  /** The components a selection leases: a value view's one component, else its fields. */
  const componentsForSelection = (fields: readonly string[]): readonly string[] =>
    view === undefined
      ? fields.map((field) => fieldComponent(entityName, field))
      : [EBB_COMPONENTS[view]];

  /** Project one replica row and attach its accessors plus row subscriptions. */
  const buildRow = (
    entity: Entity,
    fields: readonly string[] | null,
    components: readonly string[] | null,
  ): EntityRow<TFields, TAccessors> | null => {
    // Wrong-type reads (different `entity.model`) resolve to `null`
    // alongside unknown ids. Callers don't distinguish — a missing
    // row and a wrong-type row are both "no row here". A value namespace
    // adds "does not carry my component" to that list.
    if (entity.model !== entityName) return null;
    const row = visibleRow(entity, view);
    if (row === null) return null;
    const accessors = buildRowAccessors(
      entityName,
      entity.id,
      storage,
      registry,
      read.migrations,
      replica,
    );
    const subscribe = (cb: (event: EntityEvent<TFields>) => void): (() => void) =>
      subscribeToEntity(
        replica ?? null,
        entityName,
        entity.id,
        shape,
        cb as unknown as (event: EntityEvent<ShapeFields<TFields>>) => void,
        read.migrations,
        view,
        fields,
        components,
      );
    const subscribeAccessors = (cb: () => void): (() => void) =>
      subscribeToAccessors(replica ?? null, entity.id, cb);
    // Accessors spread last so a declared relationship shadows a
    // same-named field; the entity id spreads after them so it wins
    // over both.
    return {
      ...projectRow(row, shape, read.migrations, fields),
      ...accessors,
      id: entity.id,
      subscribe,
      subscribeAccessors,
    } as unknown as EntityRow<TFields, TAccessors>;
  };

  /**
   * Throw when a component the row carries is missing from its fields. A
   * selected component the row does not carry is legitimately absent; one it
   * carries that no load could install is a short read (#974).
   */
  const assertCarriedSupplied = (
    row: Entity,
    wanted: readonly string[],
    carried: readonly string[],
  ): Entity => {
    const carriedSet = new Set(carried);
    const missing = [...new Set(wanted)].filter(
      (component) =>
        carriedSet.has(component) && row.data.fields[componentField(component)] === undefined,
    );
    if (missing.length > 0) throw new MissingComponentError(row.id, missing);
    return row;
  };

  /**
   * Read one stored row from its envelope and the components asked for. Used by
   * the dual read path when a row is only in the durable store (a direct
   * adapter-backed namespace, or a row not yet mirrored into the replica).
   */
  const readStoredRow = async (
    id: string,
    meta: RowMeta,
    carried: readonly string[],
    components: readonly string[] | null,
  ): Promise<Entity> => {
    const wanted = components ?? carried;
    const fields: Record<string, FieldValue> = {};
    for (const component of wanted) {
      const value = await storage.entities.readComponent(id, component);
      if (value !== undefined) fields[componentField(component)] = value;
    }
    return assertCarriedSupplied(entityFromMeta(meta, fields), wanted, carried);
  };

  /**
   * The single-row read. `select` narrows both the projection and the
   * components held; without one the read returns every component the stored
   * row carries and holds every one that is not resident.
   *
   * The carried-set, hold and short-read guard half is transitional: it moves
   * onto the replica with #1038, which collapses the two read models
   * (`rowMeta` / `componentsOf` plus the replica index stay separate here only
   * until then).
   */
  const getRow = async (
    id: string,
    options?: { readonly select: Selection<TFields> },
  ): Promise<EntityRow<TFields, TAccessors> | null> => {
    // A selection is validated against the row's shape before any read, so an
    // unknown field fails loudly instead of returning a narrower row.
    const fields =
      options === undefined ? null : selectionFieldKeys(options.select, shape, entityName);
    const components = fields === null ? null : componentsForSelection(fields);
    // The accessors read the replica's adjacency, so bring it up to date
    // before building them. Memoized on the client, so this is one real await.
    if (replica === undefined) {
      const meta = await storage.entities.rowMeta(id);
      if (meta === null || meta.model !== entityName) return null;
      const carried = await storage.entities.componentsOf(id);
      return buildRow(await readStoredRow(id, meta, carried, components), fields, components);
    }
    await replica.hydrate();

    // Presence and model are index questions (row envelope or replica row),
    // never a whole-row store read.
    const mirrored = replica.replica.get(id);
    if (mirrored === undefined) {
      const meta = await storage.entities.rowMeta(id);
      if (meta === null || meta.model !== entityName) return null;
      const carried = await storage.entities.componentsOf(id);
      // A row the replica lost (or never folded) is rebuilt from the store's
      // component index, one component read per carried component, so the
      // entry it installs keeps the full carried set.
      const release = await replica.replica.hold(id, carried);
      try {
        const row = replica.replica.get(id);
        if (row !== undefined) {
          return buildRow(
            assertCarriedSupplied(row, components ?? carried, carried),
            fields,
            components,
          );
        }
        return buildRow(await readStoredRow(id, meta, carried, components), fields, components);
      } finally {
        release();
      }
    }
    if (mirrored.model !== entityName) return null;

    // The carried set comes from the store's component index, plus whatever
    // the replica already composes. A component with no value in memory is
    // read from the per-component store through a hold.
    const stored = await storage.entities.componentsOf(id);
    const residentFields = Object.keys(mirrored.data.fields).map((field) =>
      fieldComponent(entityName, field),
    );
    const carried = [...new Set([...stored, ...residentFields])];
    const wanted = components ?? carried;
    if (
      fields === null &&
      wanted.every((component) => replica.replica.isComponentResident(id, component))
    ) {
      return buildRow(mirrored, null, null);
    }
    const missing = wanted.filter(
      (component) => !replica.replica.isComponentResident(id, component),
    );
    const release = await replica.replica.hold(id, missing);
    try {
      const row = replica.replica.get(id) ?? mirrored;
      return buildRow(assertCarriedSupplied(row, wanted, carried), fields, components);
    } finally {
      release();
    }
  };

  return {
    query(): QueryBuilder<TFields, TJoins, NoJoins, QueryRow<TFields>> {
      // Only a directly-constructed namespace can lack the binding;
      // `createClient` always supplies one. Falling back to the storage
      // shim here would silently read a stale, scan-based path.
      if (replica === undefined) {
        throw new Error(
          `client.${entityName}.query(): no replica binding — build the namespace through createClient (or pass a ReplicaAccess)`,
        );
      }
      const binding = {
        entityName,
        registry,
        replica: replica.replica,
        results: replica.results,
        hydrated: () => replica.hydrated(),
        hydrate: () => replica.hydrate(),
        migrations: read.migrations,
      };
      // A value namespace answers `has`/`hasNot` about its one component, not
      // about a field of the shared `ebb` model.
      const context: QueryContext =
        view === undefined ? binding : { ...binding, componentFor: () => EBB_COMPONENTS[view] };
      return buildReplicaQueryBuilder<ShapeFields<TFields>, TJoins>(
        entityName,
        shape,
        context,
        view,
      ) as unknown as QueryBuilder<TFields, TJoins, NoJoins, QueryRow<TFields>>; // ShapeFields is idempotent at the type level; the runtime shape is the read shape.
    },
    get: getRow as EntityNamespace<TFields, TAccessors, TJoins>["get"],
    subscribe(
      filter: QueryFilter<TFields>,
      cb: (snapshot: CollectionSnapshot<TFields>) => void,
    ): () => void {
      if (replica === undefined) {
        // No replica binding → no engine binding for a change event. A
        // one-shot read is still available through `client.<entity>.query()`.
        return () => {
          // no-op
        };
      }
      const query = queryForFilter(entityName, filter, view);
      // The retained result is the matching id list, so the listener fires only
      // when the set of matching ids changes: a field edit that leaves a row
      // matching edits the row but not the result.
      const store = replica.results.watch<string>("collection", query, {
        ready: () => replica.hydrate(),
        isReady: () => replica.hydrated(),
        execute: () => {
          const executor =
            view === undefined
              ? createReplicaExecutor(replica.replica)
              : createComponentViewExecutor(replica.replica, view);
          return executePlan(planQuery(query), executor, (entity, field) =>
            projectedFieldValue(entity, field, shape, read.migrations),
          )
            .filter((row) => row.model === entityName)
            .map((row) => row.id);
        },
      });
      return store.subscribe(
        () => {
          // The results view holds ids; the rows are read from the replica as this
          // callback runs, after the change that could alter the set has
          // settled that entry.
          const ids = store.getSnapshot().data;
          if (ids === undefined) return;
          const entities = ids.flatMap((id) => {
            const row = replica.replica.get(id);
            if (row === undefined) return [];
            const visible = visibleRow(row, view);
            return visible === null
              ? []
              : [
                  toEntitySnapshot(
                    visible,
                    shape,
                    read.migrations,
                  ) as unknown as EntitySnapshot<TFields>,
                ];
          });
          cb({ entities, filter, count: entities.length });
        },
        // A collection subscribe never fires on subscribe itself; the first
        // run primes the store silently and later membership changes fire.
        { initial: false },
      );
    },
  };
}

/** The value shape of one platform component, read off the registry. */
function componentValueShape<TFields extends Record<string, TSchema>>(
  read: ReadCapability,
  component: string,
): TObject<ShapeFields<TFields>> {
  const shape = read.registry.componentOf(EBB_MODEL_NAME, component)?.shape;
  if (shape === undefined) {
    throw new Error(
      `the platform model "${EBB_MODEL_NAME}" does not declare "${component}"; ` +
        `the client's registry is seeded by the schema, so this is a construction bug`,
    );
  }
  return shape as unknown as TObject<ShapeFields<TFields>>;
}

/** `client.group`: the read-only namespace over rows carrying `ebb/group`. */
function createGroupNamespace(
  storage: StorageAdapter,
  read: ReadCapability,
  replica?: ReplicaAccess,
): GroupNamespace {
  return createEntityNamespace<GroupFieldMap, MembershipAccessors>(
    EBB_MODEL_NAME,
    componentValueShape<GroupFieldMap>(read, EBB_COMPONENTS.group),
    storage,
    read,
    replica,
    "group",
  );
}

/** `client.membership`: the read-only namespace over rows carrying `ebb/grant`. */
function createMembershipNamespace(
  storage: StorageAdapter,
  read: ReadCapability,
  replica?: ReplicaAccess,
): MembershipNamespace {
  return createEntityNamespace<GrantFieldMap, MembershipAccessors>(
    EBB_MODEL_NAME,
    componentValueShape<GrantFieldMap>(read, EBB_COMPONENTS.grant),
    storage,
    read,
    replica,
    "grant",
  );
}

/**
 * Build the typed namespace surface for a schema. Returns an object
 * whose keys are the schema's entity names plus the system `group` /
 * `membership` namespaces, and whose values are the per-entity
 * `EntityNamespace`s. The Proxy layer in {@link SyncClient} forwards
 * unknown property access to this map.
 */
export function buildEntityNamespaces<
  S extends Schema<Record<string, ModelDef<Record<string, TSchema>>>, unknown>,
>(
  schema: S,
  storage: StorageAdapter,
  read: ReadCapability,
  replica?: ReplicaAccess,
): EntityNamespaces<S> {
  const out: Record<string, EntityNamespace<Record<string, TSchema>>> = {};
  for (const [name, def] of Object.entries(schema.models)) {
    // The static accessor record is derived by `EntityNamespaces<S>`
    // from the schema's relationship map; the registry is the runtime
    // authority for which accessors actually attach.
    out[name] = createEntityNamespace(def.name, def.shape, storage, read, replica);
  }
  out["group"] = createGroupNamespace(storage, read, replica) as unknown as EntityNamespace<
    Record<string, TSchema>
  >;
  out["membership"] = createMembershipNamespace(
    storage,
    read,
    replica,
  ) as unknown as EntityNamespace<Record<string, TSchema>>;
  return out as EntityNamespaces<S>;
}
