/**
 * SyncClient — HTTP + SSE client for the ebb sync server.
 *
 * Responsibilities:
 * - `handshake()` — exchange actor identity and group membership
 * - `catchUp()` — paginated backfill of missed Actions
 * - `subscribe()` — open the SSE live stream and dispatch events to storage
 * - `write()` — submit locally-produced Actions
 * - `getEntity()` / `queryEntities()` — read materialized entities
 * - Manage connection state (`connecting` → `live` → `reconnecting` → `offline`)
 *
 * ## Usage
 *
 * ```ts
 * const client = createClient({ serverUrl, actorId });
 * const { groups } = await client.handshake();
 * // `subscribe` pulls the missed window for each group, runs the
 * // conflict sweep, and only then opens the live stream. The cursor
 * // is inferred from storage / `handshake()`.
 * const unsubscribe = client.subscribe(groups.map(g => g.id), (event) => {
 *   if (event.type === "data") applyToLocalState(event.action);
 * });
 * ```
 */

import {
  canonicalKey,
  encodeSync,
  type Action,
  componentField,
  componentModel,
  EBB_COMPONENTS,
  createClock,
  type Entity,
  type FieldValue,
  type HLCState,
  isComponentUpdate,
  localEvent,
  receiveRemoteHLC,
  type Update,
} from "@ebbjs/core";
import { createMemoryAdapter } from "@ebbjs/storage/memory";
import {
  applyUpdate,
  createReplica,
  entityFromMeta,
  type Replica,
  type ReplicaStats,
} from "@ebbjs/storage/replica";
import type { ReplicaRecord, StorageAdapter } from "@ebbjs/storage/types";

import { ConnectionStateMachine, type ConnectionState } from "./connection-state";
import {
  createPresence,
  type AnyPresenceRegistry,
  type PresenceApi,
  type PresenceChannelsOf,
  type PresenceRuntime,
} from "../presence/presence";
import { createComponentMigrations, type ComponentMigrations } from "./migrations";
import {
  createSseStreamFactory,
  type LiveStream,
  type LiveStreamFactory,
  type StreamOpenOptions,
} from "./stream";
import { createSinglePeerCoordination, type StoreCoordination } from "./coordination";
import {
  actions as actionsPath,
  catchUp as catchUpPath,
  entity as entityPath,
  entityQuery as entityQueryPath,
  handshake as handshakePath,
  invokeFunction as invokeFunctionPath,
} from "./endpoints";
import {
  actorHeaders,
  exchange,
  httpError,
  normalizeBaseUrl,
  parseJsonBody,
  requestJson,
  tryParseJson,
  withAbortSignal,
} from "./http";
import { createOutbox, type Outbox } from "./outbox";
import {
  createConflicts,
  findPreSyncRow,
  type ConflictSnapshot,
  type Conflicts,
} from "./conflicts";
import { subjectIds } from "./action-subjects";
import {
  readEntityHistory,
  replayEntity,
  type HistoryEvent,
  type HistoryOptions,
  type ReplayOptions,
} from "./history";
import type { ReadonlyObservable } from "./observable";
import { createFlushScheduler, type FlushScheduler } from "./flush-scheduler";
import { createOutboxObserver, type OutboxObserver } from "./outbox-observer";
import { createClientStatus, type ClientStatus, type ClientStatusController } from "./status";
import { defaultPlatform, type Platform } from "./platform";
import {
  applyLifecycleEvent,
  type AppLifecycle,
  type LifecycleActions,
  type WakeOptions,
} from "./lifecycle";
import { createQueryResults, type QueryResults } from "./query-results";
import {
  evictableRowIds,
  mergeReplicaRecords,
  scopeEvictedGroupIds,
  withRetainedRows,
} from "./scope-eviction";
import { createSubscriptionRegistry, type SubscriptionRegistry } from "./subscriptions";
import { backoffDelayMs } from "./backoff";
import {
  AppendOnlyViolationError,
  logEntriesOf,
  logRewrites,
  ModelRegistry,
  type ConflictScope,
  EntityValidationError,
  TextDocument,
  TextDocumentRegistry,
  seedRegistry,
  type ModelDef,
  type Filter,
  type RelationshipDef,
  type Schema,
  type ValidationViolation,
} from "@ebbjs/schema";
import {
  buildRelationshipWrite as buildRelationshipWriteFree,
  type BuildRelationshipWriteOptions,
  type BuildRelationshipWriteResult,
} from "./relationship";
import { buildEntityNamespaces, type EntityNamespaces } from "./namespace";
import { readEntityMemberships } from "./entity-group";
import { readReplicaRow } from "./replica-row";
import { grantsOf } from "@ebbjs/write";
import { createBackfill, type Backfill } from "./backfill";
import { createGroupListing, LISTING_SEED_ACTOR_ID, type GroupListing } from "./group-listing";
import {
  ActionRejectedError,
  createActionRuntime,
  type ActionCapability,
  type ActionRejection,
} from "./drafts";
import {
  FunctionCallError,
  toFunctionReturn,
  type AnyFunctionContract,
  type FunctionCallOptions,
  type FunctionCallResult,
  type FunctionsNamespace,
} from "../functions";
import {
  PermissionError,
  collectPermissionViolations,
  queryActorPermission,
  queryEntityPermission,
  type CanResult,
  type CanSubject,
  type PermissionQuery,
  type PermissionVerb,
} from "./permission";
import {
  ActionDefinitionError,
  RUN,
  type Action as BoundAction,
  type ActionDef,
  type AnyActionDef,
} from "../schema/action";
import { generateId } from "@ebbjs/core";
import { assertSeedAccepted, buildSeedAction, type SeedData } from "@ebbjs/core/seed";
import type { TSchema } from "@sinclair/typebox/type";

type AnyModelDef = ModelDef<Record<string, TSchema>>;
type AnyRelationshipDef = RelationshipDef<AnyModelDef, AnyModelDef>;
type AnySchema = Schema<
  Record<string, AnyModelDef>,
  Record<string, AnyRelationshipDef> | undefined
>;
import type {
  CatchUpResponse,
  ControlEvent,
  EntityQueryResponse,
  EntityResponse,
  GroupInfo,
  HandshakeRequest,
  HandshakeResponse,
  RegistryViolationContext,
  RegistryViolationListener,
  Rejection,
  SSEEvent,
  SyncClientOptions,
  WriteResponse,
} from "./types";

const DEFAULT_RECONNECT_INITIAL_MS = 1_000;
const DEFAULT_RECONNECT_MAX_MS = 60_000;
const MAX_RECONNECT_ATTEMPTS = 10;
const DEFAULT_REPLICA_SAVE_EVERY = 100;
const DEFAULT_REPLICA_SAVE_INTERVAL_MS = 5_000;

/**
 * Why {@link SyncClient.connectAndDrain} stopped draining. Only `ended` and
 * `error` carry text for the reconnect log, and the no-stream case carries
 * none at all, so no error message can be mistaken for it.
 */
type DrainOutcome =
  | { readonly kind: "no-stream" }
  | { readonly kind: "cancelled" }
  | { readonly kind: "parked" }
  | { readonly kind: "ended"; readonly reason: string }
  | { readonly kind: "error"; readonly reason: string };

const NO_STREAM: DrainOutcome = { kind: "no-stream" };

/**
 * A park closed the stream under a running drain (#983, #985). Not a failure:
 * no attempt is counted and no timer armed, because either the host told us its
 * timers may not run or this instance is not the store's writer — a wake, or a
 * promotion, is what re-enters the loop.
 */
const PARKED: DrainOutcome = { kind: "parked" };

/**
 * Why the connection is parked (#983, #985): the host said the app may not
 * run, or this instance is not the store's writer.
 */
type ParkReason = "host" | "election";

/** What the last replica hydration read and how long it took (#499). */
export interface ReplicaLoadReport {
  /** Wall-clock time from store load through the outbox overlay, in ms. */
  readonly durationMs: number;
  /** Row entries restored from the persisted replica record. */
  readonly recordEntities: number;
  /** Log entries replayed after the record's position. */
  readonly tailEntries: number;
  /** Updates applied from those entries. */
  readonly tailActions: number;
  /** Durable outbox entries overlaid on the hydrated base. */
  readonly outboxEntries: number;
  /** The record's/log's append position after hydration. */
  readonly position: number;
  /** The replica revision after hydration. */
  readonly revision: number;
}

/**
 * Read-only observables over the client's sync state, mounted as
 * `client.sync`. Each is a synchronous `get()` plus a `subscribe(cb)`
 * that fires on change, so application UI can read them without polling
 * and without reaching into internals.
 *
 * Resolution / mutation stays on the owning surface (`client.conflicts`,
 * the outbox writer): `sync` never exposes a write path.
 */
export interface SyncObservables {
  /** Unresolved LWW conflicts awaiting an application decision. */
  readonly conflicts: ReadonlyObservable<ConflictSnapshot>;
  /** Write-buffer depth + last flush latency (#369). */
  readonly outbox: OutboxObserver;
  /**
   * Entity ids whose content is being backfilled from the server because
   * a membership row names an entity the local cache lacks (#475). Read
   * synchronously so a UI can render a pending row rather than an empty
   * one while the read is in flight.
   */
  readonly backfill: ReadonlyObservable<readonly string[]>;
}

/**
 * A request refused because {@link SyncClient.close} already ran. Every write
 * path reports a closed client this way rather than as whatever the transport
 * or the scheduler happened to throw.
 */
export class ClientClosedError extends Error {
  constructor(cause?: unknown) {
    super("SyncClient is closed: the request was aborted by close()", { cause });
    this.name = "ClientClosedError";
  }
}

/**
 * The sync client. `R` is the presence channel registry the client was built
 * with (`definePresence(...)`); it defaults to `undefined`, which leaves
 * `client.presence` on dynamic, unvalidated channels.
 */
export class SyncClient<
  R extends AnyPresenceRegistry | undefined = undefined,
> implements PermissionQuery {
  readonly serverUrl: string;
  readonly actorId: string;
  /**
   * Local app label (#732), or `undefined` when the client is unscoped.
   * A sync filter only: the actor's grants remain the whole boundary.
   */
  readonly appId: string | undefined;
  readonly storage: StorageAdapter;
  /**
   * The engine's materialized read model (#496): a mutable set of rows with
   * a per-model index, a monotonic revision, and a change journal. Reads are
   * synchronous and return shared rows. Hydrated by {@link hydrateReplica};
   * the async `storage.entities` shim keeps non-engine callers working until
   * the engine signal re-homes them (#512/#520).
   */
  readonly replica: Replica;
  /** Read migrations for stored component versions (#804); absent without a schema. */
  readonly componentMigrations: ComponentMigrations | undefined;
  /**
   * The reactive query result view (#512) over {@link subscriptions}. Namespaces
   * and hooks read results through it, so a remount gets the result the registry
   * still holds and every subscriber sees one invalidation stream. It owns no
   * results and no timers: the registry holds them and one `residencyTtlMs`
   * decides how long an unwatched result and its claims stay warm (#941).
   */
  readonly results: QueryResults;
  /**
   * Every live query and row subscription (#937): one entry each, with its own
   * revision cursor and the residency claims its dependencies need. Dispatch
   * and hold ownership live here. A released query result goes inactive rather
   * than away, keeping its result and claims for the one residency TTL, so the
   * registry is also where a remount finds it.
   */
  readonly subscriptions: SubscriptionRegistry;
  /**
   * Ephemeral presence: send on declared channels, read the peers observed on
   * the live stream (#677). Keyed by the registry passed to
   * {@link SyncClientOptions.presence}: its channels when declared, the dynamic
   * map without one.
   */
  readonly presence: PresenceApi<PresenceChannelsOf<R>>;
  /**
   * The runtime behind {@link presence}. The client owns it because the stream
   * does: `handleSSEEvent` folds every `presence` packet in before the
   * subscriber sees it, and {@link closeStream} drops the peers because a
   * disconnected client cannot know its peer set.
   */
  private readonly presenceRuntime: PresenceRuntime;
  readonly registry: ModelRegistry;
  readonly schema?: AnySchema;
  /**
   * Local write buffer. Every locally-authored Action passes through
   * here — `write()` enqueues (optimistically applying it) and flushes
   * — so entry lifecycle (pending / acknowledged / error) and depth
   * counters are observable, and the sync-echo receipt hook
   * (`_applyAction`) can retire an entry once it returns over the
   * stream.
   */
  readonly outbox: Outbox;
  /**
   * Owns *when* the outbox flushes: debounces a burst of `write()` calls
   * into one batched POST and retries an `unreachable` flush with bounded
   * backoff on its own attempt counter. `flushNow()`, `flushLatency`, and
   * `close()`'s teardown all live here. The connection loop holds the gate
   * through catch-up and releases it at the rebase checkpoint (#309).
   */
  readonly flushScheduler: FlushScheduler;
  /**
   * Application-facing conflict surface: the losing Actions LWW detection
   * moved off the pending write path, plus their resolution. `count()` is
   * #125's conflict-count source.
   */
  readonly conflicts: Conflicts;
  /**
   * Read-only sync observables. `client.sync.conflicts`,
   * `client.sync.outbox`, and `client.sync.backfill` each publish a
   * synchronous `get()` plus a `subscribe(cb)` that fires on change, so
   * application UI can render conflict / pending depth / in-flight
   * backfill without polling or reaching into internals.
   */
  readonly sync: SyncObservables;
  /**
   * Aggregate read-only status (#371): the connection phase, `lastSyncedAt`,
   * and the `client.sync.outbox` / `client.sync.conflicts` snapshots in one
   * place, so a framework binding subscribes once. `lastSyncedAt` is the
   * epoch-ms wall time of the last applied remote Action or completed
   * catch-up, or `null` before the first sync.
   */
  readonly status: ReadonlyObservable<ClientStatus>;
  /** The status observable's write side (`markSynced`), private to the client. */
  private readonly statusController: ClientStatusController;
  /**
   * Fired only by {@link close()}: one teardown point for every request the
   * client has in flight, so none of them resolves into a closed storage
   * adapter.
   */
  private readonly abortController = new AbortController();
  /** The caller's fetch, carrying the abort signal above. */
  private readonly fetchImpl: typeof fetch;
  private readonly reconnectInitialMs: number;
  private readonly reconnectMaxMs: number;
  /** The host seam the client resolves once and threads to everything it owns. */
  private readonly platform: Platform;
  /**
   * Where the live feed comes from, and whether this instance runs one at
   * all (#982). Defaults to the SSE factory over this client's fetch.
   */
  private readonly streamFactory: LiveStreamFactory;
  /**
   * Who writes this local store (#985). Defaults to the single-peer constant,
   * so a client that passes no coordination is always the writer.
   */
  private readonly coordination: StoreCoordination;
  /** The claim this client has in flight, so two subscriptions cannot race one. */
  private claiming: Promise<void> | null = null;
  private unsubscribeCoordination: (() => void) | null = null;

  private readonly stateMachine = new ConnectionStateMachine();
  /** Active live subscriptions keyed by group-list hash. We allow at most one. */
  private activeSub: ActiveSubscription | null = null;
  /** Reconnect bookkeeping. */
  private reconnectAttempt = 0;
  private reconnectTimer: unknown = null;
  /** Resolver invoked when the reconnect timer fires or is cleared. */
  private reconnectTimerResolve: (() => void) | null = null;
  /** Latest per-group cursors, refreshed by `catchUp` and SSE receipt. */
  private groupCursors: Map<string, number> = new Map();
  /**
   * The app lifecycle source the host supplied (#983), and its unsubscribe.
   * Absent means a host that never suspends, which is the path every client
   * took before the seam: no listener, no timers, no transitions.
   */
  private readonly lifecycle: AppLifecycle | undefined;
  private unsubscribeLifecycle: (() => void) | null = null;
  /**
   * Why the connection is parked, or `null` when it is not. One field rather
   * than one flag per park, because the host's suspension and the election's
   * demotion are the same connection state and differ only in which wake ends
   * them. A suspension outranks an election park while both apply: a promotion
   * must not reopen a stream the host has not come back for.
   */
  private parkReason: ParkReason | null = null;
  /**
   * Set while a wake re-runs the reconnect path. The loop's stream is already
   * gone, so the wake returns it to the top of its loop instead of the client
   * opening a second one alongside it.
   */
  private lifecycleWaking = false;
  /** Resolver a parked subscription loop waits on until its park ends. */
  private parkWakeResolve: (() => void) | null = null;
  /**
   * The election's answer this client has already acted on. `onChange` fires
   * once on subscribe with the current value, so the subscription records this
   * before it arrives: an instance that starts as a reader was never a writer
   * and has nothing to demote.
   */
  private coordinated = true;
  /**
   * Deterministic content hash of the composed schema. Computed
   * once at construction and advertised as `schema_hash` on every
   * handshake. `undefined` when no schema was configured.
   */
  private readonly schemaHash: string | undefined;
  /**
   * Latest actor's group memberships with permissions, populated by
   * `handshake()`. The write path's local permission pass
   * ({@link collectPermissionViolations}) reads this to fast-fail an
   * Update the actor lacks `<type>.<verb>` for, before it is enqueued.
   * Empty until the first `handshake()`; the pass is skipped then and
   * the server stays the authority.
   */
  private actorGroups: { id: string; permissions: readonly string[] }[] = [];
  /**
   * Whether `handshake()` has completed at least once. Distinguishes the
   * genuinely unknown pre-handshake state from a handshake that reported
   * zero groups — the latter is a known "holds nothing". Read by the
   * `client.can(...)` query.
   */
  private handshakeRan = false;
  /**
   * The groups the previous handshake reported in this app's scope.
   * Reconcile removes only groups that actually left scope, so a client
   * that explicitly over-subscribed to an out-of-scope group keeps it:
   * app scope is not a boundary and never denies a request.
   */
  private inAppScope: Set<string> = new Set();
  /**
   * Per-client HLC clock. Advanced on every local event by
   * {@link submitRelationshipUpdates}; remote HLCs flow in via
   * `_applyAction`. The clock is per-client so writes stay
   * monotonic against the client's own catch-up window.
   */
  private readonly clock: HLCState = createClock();
  /** TextDocument registry (one document per docId, per actor). */
  private readonly textDocumentRegistry = new TextDocumentRegistry();
  /**
   * Pre-sync captures for the in-flight catch-up pass, keyed by
   * `catchUpId`: the cached row behind every at-risk buffered write,
   * read before the missed window is applied. Detection consumes the
   * pass's captures and copies them onto the conflict payload; the pass
   * releases them when it ends, so nothing outlives detection.
   */
  private readonly preSyncCaptures = new Map<string, Map<string, Entity>>();
  /**
   * User-registered listeners for schema-registry violations. Fired
   * by `emitRegistryViolations`; replaces the default `console.warn`
   * on inbound violations when at least one listener is present.
   */
  private readonly registryViolationListeners = new Set<RegistryViolationListener>();
  /**
   * Content backfill for membership rows naming unknown entities (#475):
   * reconciles the local `membership` rows against the cache and reads
   * the missing entities from the server into the action log.
   */
  private readonly backfillRunner: Backfill;
  /**
   * Cold bootstrap from the group-scoped entity listing (#476): seeds a
   * group whose view the local log cannot describe, and pins the seed's
   * watermark so a crash redoes the same listing.
   */
  private readonly groupListing: GroupListing;
  /**
   * How far each group's seeded base applied, by group id. A delivered Action
   * above every group's bound cannot have been applied by a listing seed, so
   * the per-row guard can skip the provenance lookup.
   */
  private readonly seededThrough = new Map<string, number>();
  /**
   * Highest listing-seed position applied to each row, by entity id. A row
   * is only protected from a re-delivered `put`/`delete` when its own seed
   * applied that position; the delivering group's bound is not enough, because
   * a shared row can be seeded by a different group's listing.
   */
  private readonly seededEntityThrough = new Map<string, number>();
  /** Memoized hydration of {@link replica}; see {@link hydrateReplica}. */
  private replicaHydration: Promise<void> | null = null;
  /** True once {@link loadReplica} completed, so synchronous readers can run. */
  private replicaHydrated = false;
  /** Durable Actions applied since the last persisted-replica save. */
  private replicaActionsSinceSave = 0;
  /** Periodic save timer; armed by the first unsaved Action. */
  private replicaSaveTimer: unknown = null;
  /** Serializes record writes so a slow IndexedDB save cannot interleave. */
  private replicaSaveChain: Promise<void> = Promise.resolve();
  /** True while a coalesced automatic save is running. */
  private replicaSaveInFlight = false;
  /** Another automatic save was requested while one was running. */
  private replicaSavePending = false;
  /** Full record captured before a scope eviction; merged until the next save. */
  private evictedBackup: ReplicaRecord | null = null;
  /** Groups whose rows are expected to be resident right now. */
  private replicaScope: Set<string> = new Set();
  /** Groups whose rows were evicted and need restoring before a rejoin. */
  private evictedGroupIds: Set<string> = new Set();
  /** Serializes asynchronous scope restores. */
  private replicaScopeChain: Promise<void> = Promise.resolve();
  /** The last hydration's bounded-load report. */
  private replicaLoadReport: ReplicaLoadReport | null = null;
  private readonly replicaSaveEvery: number;
  private readonly replicaSaveIntervalMs: number;

  constructor(opts: SyncClientOptions<R>) {
    // Resolved once, so one host answer covers the timers, the clocks and the
    // dev flag every collaborator below is built with.
    this.platform = opts.platform ?? defaultPlatform();
    this.serverUrl = normalizeBaseUrl(opts.serverUrl);
    this.actorId = opts.actorId;
    this.appId = opts.appId;
    this.storage = opts.storage ?? createMemoryAdapter();
    this.schema = opts.schema;
    this.schemaHash = opts.schema === undefined ? undefined : computeSchemaHash(opts.schema);
    // Empty registry makes validation a no-op.
    this.registry = opts.registry ?? buildRegistryFromSchema(opts.schema);
    if (opts.onRegistryViolation !== undefined) {
      this.registryViolationListeners.add(opts.onRegistryViolation);
    }
    this.replica = createReplica({
      versions: { declared: (component) => this.registry.versionOf(component) },
      readComponent: (id, component) => this.readStoredComponent(id, component),
      readCarried: (id) => this.readStoredCarried(id),
      residencyTtlMs: opts.residencyTtlMs,
      // One host answer for the whole client, the replica's residency timers
      // included: they are the largest timer population on the core path, and
      // an expiry is measured against the same clock as everything else.
      timers: this.platform.timers,
      now: this.platform.now,
    });
    this.componentMigrations =
      opts.schema?._migrations === undefined
        ? undefined
        : createComponentMigrations({
            registry: this.registry,
            migrations: opts.schema._migrations,
            versionOf: (id, component) => this.replica.componentVersion(id, component),
          });
    this.subscriptions = createSubscriptionRegistry(this.replica, {
      residencyTtlMs: opts.residencyTtlMs,
      timers: this.platform.timers,
      now: this.platform.now,
      dev: this.platform.dev,
    });
    this.results = createQueryResults(this.replica, this.subscriptions);
    const rawFetch = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.fetchImpl = withAbortSignal(rawFetch, this.abortController.signal);
    this.streamFactory =
      opts.stream ??
      createSseStreamFactory({ serverUrl: this.serverUrl, fetchImpl: this.fetchImpl });
    this.coordination = opts.coordination ?? createSinglePeerCoordination();
    this.coordinated = this.coordination.active();
    this.lifecycle = opts.lifecycle;
    this.reconnectInitialMs = opts.reconnectInitialMs ?? DEFAULT_RECONNECT_INITIAL_MS;
    this.reconnectMaxMs = opts.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS;
    this.replicaSaveEvery = opts.replicaSaveEvery ?? DEFAULT_REPLICA_SAVE_EVERY;
    this.replicaSaveIntervalMs = opts.replicaSaveIntervalMs ?? DEFAULT_REPLICA_SAVE_INTERVAL_MS;
    // Presence rides the live stream `subscribe()` opens: the client feeds
    // its receive store from `handleSSEEvent`, and `presence` is the public
    // API for sending on declared channels and reading the peers observed.
    // Both live for the lifetime of the client; `close()` tears them down.
    this.presenceRuntime = createPresence({
      serverUrl: this.serverUrl,
      actorId: this.actorId,
      // The wrapper withholds the client signal from a `keepalive` post, so an
      // unload handler's leave is the one presence request that outlives this.
      fetchImpl: this.fetchImpl,
      registry: opts.presence,
      timers: this.platform.timers,
      now: this.platform.now,
    });
    // The runtime's untyped methods are the same call shape the typed surface
    // exposes; the cast only restores the registry's channel typing.
    this.presence = this.presenceRuntime as unknown as PresenceApi<PresenceChannelsOf<R>>;
    // The outbox owns the whole write lifecycle, including a detected
    // conflict: a loser is a status + payload on its own row, so detection
    // is one durable write and the flush path holds it structurally.
    this.outbox = createOutbox({
      applyOptimistic: (action) => this.applyLocalAction(action),
      submit: (actions) => this.submitActions(actions),
      store: this.storage.outbox,
      // Field markers are the schema's word on merge semantics. A client
      // without a schema has no markers, so every non-structural field is
      // treated as LWW (the conservative default for conflict detection).
      // A document's `content` map merges per key, so concurrent edits to
      // different runs never conflict and a same-run race does — see the
      // outbox's recursive slot comparison.
      isLwwField: (model, component) => this.registry.isLwwField(model, component),
      // Scope is declared per component, falling back to the model's
      // default; a client without a schema resolves to `"field"`.
      conflictScope: (model, component) => conflictScopeFor(this.registry, model, component),
      isStructural: (model, component) => isStructuralFor(this.registry, model, component),
      modelConflictScope: (model) => modelConflictScopeFor(this.registry, model),
      baseGsn: () => this.appliedBaseGsn(),
      hlc: () => this.freshHlc(),
      conflictId: () => generateId("c"),
      preSyncRow: (catchUpId, subjectId) =>
        this.preSyncCaptures.get(catchUpId)?.get(subjectId) ?? null,
      readEntity: (subjectId) => this.storage.entities.get(subjectId),
    });
    // The view projects the outbox's conflicted rows; the two mechanism
    // verbs move them through the same outbox transition it reads.
    const { conflicts, observable: conflictsObservable } = createConflicts({
      outbox: this.outbox,
      reMaterialize: (action) => this.reMaterializeFromLog(action),
      flush: async () => {
        // The scheduler owns timing and background retry; an offline send
        // leaves the entry durable and pending.
        await this.flushScheduler.schedule();
      },
    });
    this.conflicts = conflicts;
    // The retry loop reuses the SSE reconnect bounds but keeps its own
    // attempt counter inside the scheduler, so an unreachable write can
    // neither reset nor be reset by the SSE backoff.
    this.flushScheduler = createFlushScheduler({
      outbox: this.outbox,
      timers: this.platform.timers,
      now: this.platform.now,
      initialMs: this.reconnectInitialMs,
      maxMs: this.reconnectMaxMs,
    });
    this.backfillRunner = createBackfill({
      storage: this.storage,
      replica: this.replica,
      fetchEntity: (entityId) => this.getEntity(entityId),
      // After teardown every read failure is a consequence of it, not news.
      isCancelled: () => this.abortController.signal.aborted,
      onAppended: (entry) => {
        this.replica.ingest(entry.action, entry.added, entry.position);
        this.noteReplicaMutation();
      },
    });
    this.groupListing = createGroupListing({
      serverUrl: this.serverUrl,
      actorId: this.actorId,
      fetchImpl: this.fetchImpl,
      storage: this.storage,
      // Same rule as backfill: nothing a closed client reports is news.
      isCancelled: () => this.abortController.signal.aborted,
      onAppended: (entries) => {
        for (const entry of entries) {
          this.noteSeededAction(entry.action);
          this.replica.ingest(entry.action, entry.added, entry.position);
        }
        this.noteReplicaMutation();
      },
    });
    this.sync = {
      conflicts: conflictsObservable,
      outbox: createOutboxObserver({
        outbox: this.outbox,
        flushLatency: () => this.flushScheduler.flushLatency,
        onFlushLatency: (listener) => this.flushScheduler.onLatencyChange(listener),
      }),
      backfill: this.backfillRunner.pending,
    };
    // Built after `sync` so the aggregate composes the fully-wired
    // child observables.
    this.statusController = createClientStatus({
      connection: this.stateMachine,
      outbox: this.sync.outbox,
      conflicts: this.sync.conflicts,
      now: this.platform.now,
    });
    this.status = this.statusController.status;
    if (this.lifecycle !== undefined) {
      this.unsubscribeLifecycle = this.lifecycle.subscribe((event) => {
        void applyLifecycleEvent(event, this.lifecycleActions()).catch(logLifecycleError);
      });
    }
    this.unsubscribeCoordination = this.coordination.onChange((active) => {
      // The first notification only reports where this instance starts.
      if (active === this.coordinated) return;
      this.coordinated = active;
      if (active) this.promoteToWriter();
      else this.demoteToReader();
    });
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  /** Current connection state. Subscribe to changes via {@link onStateChange}. */
  get state(): ConnectionState {
    return this.stateMachine.state;
  }

  /** Subscribe to connection state transitions. Returns an unsubscribe fn. */
  onStateChange(cb: (state: ConnectionState, prev: ConnectionState) => void): () => void {
    return this.stateMachine.onChange(cb);
  }

  /**
   * Force a connection-state transition. Useful for non-SSE consumers
   * (e.g., a polling-only client that wants the state machine to
   * reflect "we're connected" without opening an SSE stream). The
   * state machine otherwise only advances when `subscribe()` opens
   * or fails.
   */
  setState(state: ConnectionState): void {
    this.stateMachine.transition(state);
  }

  /**
   * Register an additional listener for schema-registry violations.
   * Returns an unsubscribe function. Multiple listeners are
   * supported; a throwing listener is isolated and does not affect
   * the others. Listeners fire for both outbound (immediately
   * before `client.write()` / `client.queryEntities()` throw
   * `EntityValidationError`) and inbound (replacing the default
   * `console.warn` on `_applyAction`) directions.
   */
  onRegistryViolation(cb: RegistryViolationListener): () => void {
    this.registryViolationListeners.add(cb);
    return () => {
      this.registryViolationListeners.delete(cb);
    };
  }

  /**
   * Build an outbound HTTP header bag carrying the actor identity. Every
   * request path funnels through the client's HTTP seam, so this stays a
   * thin delegation.
   */
  private authHeaders(extra: Record<string, string> = {}): Record<string, string> {
    return actorHeaders(this.actorId, extra);
  }

  /**
   * Close the active stream and clear the field. Swallows errors
   * because a half-closed stream is fine when we're tearing down.
   */
  private closeStream(sub: ActiveSubscription): void {
    if (!sub.stream) return;
    try {
      sub.stream.close();
    } catch {
      // ignore
    }
    sub.stream = null;
    // Presence arrives only over the stream, so a closed stream leaves the
    // peer set unknown. Stale peers must not outlive the connection.
    this.presenceRuntime.reset();
  }

  /**
   * Open the live stream for the given groups.
   *
   * Returns an `unsubscribe` function that closes the stream. Internally
   * maintains connection state and reconnects on transient failures using
   * exponential backoff (capped at `reconnectMaxMs`).
   *
   * Before opening (or re-opening) the stream, every subscribed group is
   * caught up from its stored cursor and the Outbox's inbound conflict
   * sweep runs. Pending writes are held from the wire until that rebase
   * phase completes, so a local Action can never be posted before it has
   * been checked against the missed window (#309).
   *
   * The `onEvent` callback fires for every data / control / presence event
   * the server emits, and for each Action replayed by the catch-up phase.
   * Data events are also appended to `storage.actions` so the storage
   * adapter stays in sync; callers that don't want this can pass a
   * different `storage` or use the raw event handler.
   *
   * A presence event lands in `client.presence` before the callback runs,
   * so presence scope is the groups passed here.
   *
   * Calling `subscribe` again replaces the active subscription: the
   * previous stream and callback are torn down, and the previous
   * `unsubscribe` becomes inert. Only the latest call's `unsubscribe`
   * stops the stream.
   *
   * The two-argument form infers its resume point the way
   * `catchUp(groupId)` does — the durable storage cursor, then the
   * cursors cached by `handshake()`. `fromGsn` in the three-argument form
   * is only a fallback for when nothing is cached.
   */
  subscribe(groupIds: readonly string[], onEvent: (event: SSEEvent) => void): () => void;
  subscribe(
    groupIds: readonly string[],
    fromGsn: number,
    onEvent: (event: SSEEvent) => void,
  ): () => void;
  subscribe(
    groupIds: readonly string[],
    fromGsnOrOnEvent: number | ((event: SSEEvent) => void),
    onEvent?: (event: SSEEvent) => void,
  ): () => void {
    const isCallbackForm = typeof fromGsnOrOnEvent === "function";
    const callback = isCallbackForm ? fromGsnOrOnEvent : onEvent;
    if (typeof callback !== "function") {
      throw new TypeError("subscribe: an event callback is required");
    }
    const fromGsn = isCallbackForm ? 0 : fromGsnOrOnEvent;

    if (this.activeSub !== null) {
      // The new call takes over the session. Hold the flush gate through
      // the handover so a write parked by the old rebase cannot reach the
      // wire before the new catch-up sweep (#309).
      this.cancelSubscription(this.activeSub, true);
    }

    const sub: ActiveSubscription = {
      groupIds: [...groupIds],
      onEvent: callback,
      cancelled: false,
      stream: null,
      looping: false,
      fromGsn,
    };
    this.activeSub = sub;
    // A new subscription starts from the election's answer, not from a park the
    // session before it left behind. A host suspension still applies: the app is
    // away whatever the election says.
    if (this.parkReason === "election") this.parkReason = null;
    this.applyReplicaScope(sub.groupIds);

    // Transition to `connecting` unless already there or live.
    const s = this.stateMachine.state;
    if (s !== "live" && s !== "connecting") {
      this.stateMachine.transition("connecting");
    }

    this.runSubscriptionLoop(sub);
    // A plain unsubscribe ends the session; it is not a group leaving the
    // subscription. Residency follows the explicit group set, so the caller
    // can tear down and re-open the stream without wiping the replica.
    return () => this.cancelSubscription(sub);
  }

  /**
   * `POST /sync/handshake` — exchange identity and group membership.
   *
   * On success, the per-group cursors returned by the server are cached so
   * subsequent `catchUp` / `subscribe` calls can pick up where we left off.
   * With a local `appId`, groups outside that app's scope are dropped here,
   * and an active subscription loses any group that left scope (#732).
   */
  async handshake(opts: HandshakeRequest = {}): Promise<HandshakeResult> {
    await this.hydrateReplica();
    const url = `${this.serverUrl}${handshakePath()}`;
    const body = JSON.stringify({
      // The server validates these against its watermark and answers
      // `cursor_valid: false` when it has lost state below them, so it must
      // see what the client actually has rather than an empty map.
      cursors: opts.cursors ?? (await this.persistedCursors()),
      schema_version: opts.schema_version ?? this.schema?.version,
      min_supported_version: opts.min_supported_version ?? this.schema?.minSupportedVersion,
      schema_hash: opts.schema_hash ?? this.schemaHash,
    });

    const data = await requestJson<HandshakeResponse>(
      this.fetchImpl,
      url,
      {
        method: "POST",
        headers: this.authHeaders({ "Content-Type": "application/json" }),
        body,
      },
      "handshake",
    );
    const result: HandshakeResult = {
      actorId: data.actor_id,
      groups: data.groups.map(toGroupInfo).filter((group) => isInAppScope(group.apps, this.appId)),
    };

    // A rejected cursor means the server's log no longer holds a window the
    // client's bases had applied, so every group's base is suspect: reset the
    // local sync state (keeping the outbox) and let each subscribed group
    // re-seed. Every group is reset, not just the rejected one, because the
    // append-only log cannot forget one group's seeded rows.
    if (result.groups.some((group) => !group.cursorValid)) {
      await this.resetSyncState();
    }

    // Refresh the cursor cache from the server's authoritative cursors. An
    // invalidated group starts from nothing so its bootstrap seeds it: a
    // cursor restored from the server would claim a view the local reset
    // just dropped.
    this.groupCursors.clear();
    this.actorGroups = result.groups.map((g) => ({ id: g.id, permissions: g.permissions }));
    this.handshakeRan = true;
    for (const g of result.groups) {
      if (g.cursorValid) this.groupCursors.set(g.id, g.cursor);
    }
    this.reconcileSubscriptionScope(new Set(result.groups.map((group) => group.id)));
    return result;
  }

  /**
   * Re-run the handshake and reconcile the live subscription with the
   * membership it reports (#734). The control event is a wake-up, not a
   * delta, so the handshake is the authority: a group that joined is unioned
   * into the subscription, a group that left is dropped, and the reconnect
   * loop re-runs `bootstrapGroupListing` / catch-up on the new set before it
   * reopens the stream. The console's app scope has already filtered the
   * handshake result, so an out-of-scope group is never added here either.
   *
   * Only the difference counts: a group whose membership did not change
   * keeps whatever subscription state the caller chose, so an app
   * deliberately subscribed to a subset is not force-subscribed to the rest.
   *
   * Runs on a `groups_changed` control event and on every reconnect once a
   * handshake has run, so a change whose event was lost with a dropped
   * stream is still reconciled.
   */
  private async refreshMembership(): Promise<void> {
    if (!this.handshakeRan) {
      // No previous set to diff against. Learn the membership (the write
      // path and cursor cache read it) but leave the caller's explicit
      // subscription alone rather than treating every group as gained.
      await this.handshake();
      return;
    }
    const previous = new Set(this.actorGroups.map((group) => group.id));
    const { groups } = await this.handshake();
    const next = new Set(groups.map((group) => group.id));
    this.reconcileLiveMembership(
      [...next].filter((groupId) => !previous.has(groupId)),
      new Set([...previous].filter((groupId) => !next.has(groupId))),
    );
  }

  /**
   * Merge a membership delta into the active subscription. An added group
   * joins it unconditionally: the client asked to stay current with its
   * membership, and the group starts with no local view, so the reconnect
   * loop's bootstrap seeds it. A removed group leaves, and eviction drops
   * its resident rows with the rest of the scope.
   */
  private reconcileLiveMembership(added: readonly string[], removed: ReadonlySet<string>): void {
    const sub = this.activeSub;
    if (sub === null || sub.cancelled) return;
    const kept = sub.groupIds.filter((groupId) => !removed.has(groupId));
    for (const groupId of added) {
      if (!kept.includes(groupId)) kept.push(groupId);
    }
    this.applyLiveSubscription(kept);
  }

  /**
   * Adopt a new group set on the live subscription: evict what left, reopen
   * the stream so the reconnect loop seeds and catches up before going live
   * again, and leave an unchanged set alone. An empty set is not a valid
   * live subscription, so the session ends instead of reconnecting into a
   * 400 forever; a later `subscribe()` reopens it.
   */
  private applyLiveSubscription(kept: readonly string[]): void {
    const sub = this.activeSub;
    if (sub === null || sub.cancelled) return;
    const unchanged =
      kept.length === sub.groupIds.length && kept.every((id, i) => id === sub.groupIds[i]);
    if (unchanged) return;
    this.applyReplicaScope(kept);
    if (kept.length === 0) {
      this.cancelSubscription(sub);
      return;
    }
    sub.groupIds = [...kept];
    this.closeStream(sub);
  }

  /**
   * Drop groups that left this app's scope from the live subscription.
   * Only the difference from the previous handshake counts: a group the
   * client over-subscribed to was never in scope, so this never takes it
   * away. The app owns its subset, and a group the actor merely gained is
   * not added here — that is a membership question, handled by
   * {@link refreshMembership}. A removed group's rows are evicted and the
   * stream reopens without it, so the server stops pushing it.
   */
  private reconcileSubscriptionScope(nextInScope: ReadonlySet<string>): void {
    if (this.appId === undefined) return;
    const left = new Set([...this.inAppScope].filter((groupId) => !nextInScope.has(groupId)));
    this.inAppScope = new Set(nextInScope);
    if (left.size === 0) return;
    const sub = this.activeSub;
    if (sub === null) return;
    this.applyLiveSubscription(sub.groupIds.filter((groupId) => !left.has(groupId)));
  }

  /**
   * The cursors the client actually holds, as the handshake request's map.
   * A group mid-seed has no cursor yet, so it is omitted rather than sent
   * as `0`: the server would validate a claim the client never made.
   */
  private async persistedCursors(): Promise<Record<string, number>> {
    const records = await this.storage.cursors.records();
    const cursors: Record<string, number> = {};
    for (const [groupId, record] of records) {
      if (record.cursor !== undefined) cursors[groupId] = record.cursor;
    }
    return cursors;
  }

  /**
   * Drop every local sync base: the action log (with the entity cache and
   * persisted replica it feeds), the group cursors, and the materialized
   * rows. The outbox survives — those Actions are the user's writes, and
   * their echo re-establishes them on the freshly seeded base.
   */
  private async resetSyncState(): Promise<void> {
    await this.hydrateReplica();
    await this.storage.reset();
    this.replica.load({ ...this.replica.toRecord(), position: 0, revision: 0, entries: [] });
    this.groupCursors.clear();
    this.seededThrough.clear();
    this.seededEntityThrough.clear();
    this.replicaActionsSinceSave = 0;
    this.evictedBackup = null;
    this.evictedGroupIds.clear();
  }

  /**
   * Seed one group from the listing when its view is not complete yet,
   * then restore the optimistic rows the seed's full-replacement `put`s
   * would otherwise hide from the async `entities` shim.
   *
   * Runs inside the rebase phase, before the flush gate releases: a pending
   * write is stamped with the base GSN, so it must not be posted while the
   * base it was authored against is still changing.
   */
  private async bootstrapGroupListing(groupId: string): Promise<void> {
    const result = await this.groupListing.bootstrap(groupId);
    if (result.through > 0) {
      this.seededThrough.set(
        groupId,
        Math.max(result.through, this.seededThrough.get(groupId) ?? 0),
      );
    }
    if (result.seeded) {
      await this.reapplyOutbox();
      await this.persistReplica();
    }
    if (result.cursor !== null && result.cursor > (this.groupCursors.get(groupId) ?? 0)) {
      this.groupCursors.set(groupId, result.cursor);
    }
  }

  /**
   * Re-place every live outbox Action on top of a freshly seeded base.
   *
   * The composed replica already stacks its optimistic overlay over the
   * seeded rows, but an overlay `put` was authored against the previous
   * base and the seed's full-replacement `put` lands under it either way —
   * so the overlay is rebuilt and mirrored into the shim, which has no
   * overlay of its own.
   */
  private async reapplyOutbox(): Promise<void> {
    for (const entry of await this.storage.outbox.list()) {
      this.replica.discard(entry.action.id);
      this.replica.optimistic(entry.action);
      await this.mirrorReplicaRows(entry.action);
    }
  }

  /**
   * `GET /sync/groups/:group_id?offset=N` — paginated catch-up of missed Actions.
   *
   * If `fromGsn` is omitted, uses the last cached cursor for the group
   * (populated by `handshake`, `catchUp`, or a server-requested reconnect).
   */
  async catchUp(groupId: string, fromGsn?: number): Promise<CatchUpResponse> {
    await this.hydrateReplica();
    const offset =
      fromGsn ?? (await this.storage.cursors.get(groupId)) ?? this.groupCursors.get(groupId) ?? 0;
    const url = `${this.serverUrl}${catchUpPath(groupId, offset)}`;
    const { response, text } = await exchange(this.fetchImpl, url, {
      method: "GET",
      headers: this.authHeaders(),
    });

    if (!response.ok) {
      if (response.status === 403) {
        throw new Error(`catchUp: not a member of group ${groupId}`);
      }
      throw httpError(response, "catchUp", text);
    }

    const actions = parseJsonBody<CatchUpResponse["actions"]>(text, "catchUp");
    const nextOffsetHeader = response.headers.get("stream-next-offset");
    const upToDateHeader = response.headers.get("stream-up-to-date");
    const nextOffset = nextOffsetHeader !== null ? Number(nextOffsetHeader) : null;
    const upToDate = upToDateHeader === "true" || nextOffset === null;

    // Apply every action to the storage adapter inline (rather than
    // waiting for `subscribe`) because catch-up happens before subscribing.
    // `_applyAction` validates against the registry (warn-and-log on
    // incoming violations) and advances `storage.cursors[groupId]` to the
    // max GSN it sees, so we read it back once instead of re-aggregating.
    for (const action of actions) {
      await this._applyAction(action, groupId);
    }
    const stored = await this.storage.cursors.get(groupId);
    if (stored !== null) {
      const prev = this.groupCursors.get(groupId) ?? 0;
      if (stored > prev) {
        this.groupCursors.set(groupId, stored);
      }
    }

    // A catch-up that reached the head is a sync point even when it
    // carried no Actions. A further page is still behind, so stamping
    // now would overstate freshness.
    if (upToDate) {
      this.statusController.markSynced();
      await this.persistReplica();
    }

    return { actions, nextOffset, upToDate };
  }

  /**
   * `POST /sync/actions` — submit a batch of locally-produced Actions
   * via the {@link Outbox}.
   *
   * Validates each action against the local `ModelRegistry`, then
   * enqueues it (optimistically applying its Updates to the local
   * cache) and flushes the buffer. Returns the server's response; the
   * server may reject some actions (permissions, HLC drift) and the
   * caller decides how to handle them. Re-submitting an Action the
   * server has already committed (same `action_id`) is an idempotent
   * no-op: it returns success with no `rejected[]` entry. Accepted
   * actions stay in the outbox as `acknowledged` until their sync echo
   * arrives.
   *
   * Schema violations throw `EntityValidationError` aggregating every
   * violation across the batch before anything is enqueued — matches
   * the server's `rejected[]` mental model so callers handle
   * client-side and server-side rejections uniformly. A locally-known
   * permission refusal throws `PermissionError` (also before any
   * enqueue) once `handshake()` has populated the actor's groups.
   */
  async write(actions: readonly Action[]): Promise<WriteResponse> {
    if (this.abortController.signal.aborted) throw new ClientClosedError();
    if (actions.length === 0) {
      return { rejected: [] };
    }
    const violations = collectViolations(actions, this.registry);
    if (violations.length > 0) {
      this.emitRegistryViolations(violations, { direction: "outbound" });
      throw new EntityValidationError(violations);
    }
    await this.hydrateReplica();
    const permissionViolations = await collectPermissionViolations(actions, {
      actorId: this.actorId,
      actorGroups: this.actorGroups,
      storage: this.storage,
    });
    if (permissionViolations.length > 0) {
      throw new PermissionError(permissionViolations);
    }
    await this.refuseLogRewrites(actions);
    for (const action of actions) {
      await this.outbox.enqueue(action);
    }
    // The outbox owns entry state; this legacy return shape reports only
    // the server's per-Action rejections. The scheduler owns *when* the
    // flush happens and retries an unreachable submit in the background,
    // so a throw here is the first attempt's failure, not a give-up.
    const outcome = await this.flushScheduler.schedule();
    if (outcome.kind === "unreachable") {
      // A submit the teardown aborted is not an unreachable server.
      throw this.abortController.signal.aborted
        ? new ClientClosedError(outcome.error)
        : outcome.error;
    }
    if (outcome.kind === "partial") return { rejected: outcome.rejected };
    return { rejected: [] };
  }

  /**
   * Refuse an append-only log rewrite before it is queued. A log component's
   * entries may only be added, never replaced: a batch may add entry keys,
   * never rewrite one.
   */
  private async refuseLogRewrites(actions: readonly Action[]): Promise<void> {
    for (const action of actions) {
      for (const update of action.updates) {
        if (!isComponentUpdate(update)) continue;
        if (update.method === "drop") continue;
        if (!this.registry.isLogField(componentModel(update.component), update.component)) continue;

        // The replica is the read path, but a store-backed row may not be
        // resident there yet. An identical value under an existing key is
        // the same entry (a local write's optimistic entry, or a re-delivery);
        // only a different value under an existing key is a rewrite. A key the
        // replica does not know may still be durable, so only that residue pays
        // for the component's stored value.
        const incoming = logEntriesOf(update.data);
        const known = logEntriesOf(
          componentValueOf(this.replica.get(update.subject_id), update.component),
        );

        const violated = new Set(logRewrites(incoming, known));
        const unknown = new Map([...incoming].filter(([key]) => !known.has(key)));
        if (unknown.size > 0) {
          const stored = await this.storage.entities.readComponent(
            update.subject_id,
            update.component,
          );
          for (const key of logRewrites(unknown, logEntriesOf(stored))) {
            violated.add(key);
          }
        }
        if (violated.size > 0) throw new AppendOnlyViolationError(update.component, [...violated]);
      }
    }
  }

  /**
   * Seed plain-data rows through the public write path as one Action,
   * applying the shared rejection-tolerance policy
   * ({@link assertSeedAccepted}): duplicate / already-exists rejections
   * are ignored, anything else throws `SeedRejectedError`.
   *
   * Schema-less: the rows carry their own field envelopes and ids, so a
   * client without a schema can still seed fixture data.
   *
   * With a local `appId`, a group seeded without an explicit `apps` map is
   * scoped to that app; an explicit scope always wins.
   */
  async seed(data: SeedData): Promise<void> {
    const scoped = withDefaultAppScope(data, this.appId);
    const response = await this.write([buildSeedAction(this.actorId, scoped)]);
    assertSeedAccepted(response.rejected);
  }

  /**
   * Read-only permission query (#322): ask the question the write-path
   * pre-check answers, so an app can hide or disable a control instead of
   * catching {@link PermissionError}.
   *
   * The global form asks whether the actor holds `<subject>.<verb>` in any
   * of its groups, matching by ancestry: a `note.*` grant also covers
   * `note/body.update`. The per-entity form names no component, so it
   * resolves a user row at its model and a platform row at the subject its
   * own rule names; a field-only grant therefore reports `denied` there.
   * The result is a discriminated union: `denied`
   * carries the same {@link PermissionViolation} the write path throws —
   * the missing permission, plus the consulted groups — and `unknown`
   * (no handshake, an unresolvable entity, or an entity with no local
   * owner) means the server remains the authority — it is never reported
   * as `denied`. The query reflects committed state, so it does not see
   * an Action's in-flight group bootstrap; the write path is the
   * authority on that.
   */
  can(permission: string): Promise<CanResult>;
  can(subject: CanSubject, verb: PermissionVerb): Promise<CanResult>;
  async can(first: string | CanSubject, verb?: PermissionVerb): Promise<CanResult> {
    await this.hydrateReplica();
    const ctx = {
      actorId: this.actorId,
      actorGroups: this.actorGroups,
      storage: this.storage,
      handshaken: this.handshakeRan,
    };
    if (verb === undefined) {
      if (typeof first !== "string") {
        throw new TypeError("can(): the global form takes a permission string");
      }
      return queryActorPermission(first, ctx);
    }
    return queryEntityPermission(first, verb, ctx);
  }

  /**
   * The network leg of the write path. Called by the Outbox's
   * `flush()`; callers go through `write()` so validation and
   * optimistic apply happen first.
   */
  private async submitActions(actions: readonly Action[]): Promise<WriteResponse> {
    const body = encodeSync({ actions });
    const { response, text } = await exchange(this.fetchImpl, `${this.serverUrl}${actionsPath()}`, {
      method: "POST",
      headers: this.authHeaders({ "Content-Type": "application/msgpack" }),
      body: body as BodyInit,
    });

    if (!response.ok) throw httpError(response, "write", text);

    const parsed = parseJsonBody<{ rejected?: Rejection[] }>(text, "write");
    const rejected = parsed.rejected ?? [];
    return { rejected };
  }

  /**
   * Wrap a batch of pre-built Updates in a single Action and submit
   * via `write`. The namespace's `link` / `unlink` / `setLinks`
   * methods use this to ship wire Updates without the caller
   * hand-rolling `createAction` calls.
   *
   * HLC ordering: the Action's HLC is minted from the client's
   * internal clock. Remote HLCs received on the SSE stream merge
   * into the same clock via {@link receiveRemoteHLC} so subsequent
   * local events stay monotonic.
   */
  async submitRelationshipUpdates(updates: readonly Update[]): Promise<WriteResponse> {
    if (updates.length === 0) {
      return { rejected: [] };
    }
    const { createAction } = await import("@ebbjs/core");
    // Advance the clock for the local event so the Action's HLC
    // is monotonically greater than any prior local / remote HLC.
    this.freshHlc();
    const { action } = createAction({
      actorId: this.actorId,
      updates: [...updates],
      clock: this.clock,
    });
    const response = await this.write([action]);
    // `flush()` submits every buffered Action, so the server's `rejected[]`
    // can name Actions other than the one minted here. Report only this
    // Action's refusal to the caller — the outbox records every rejection
    // as an errored entry, so the rest are not lost.
    return { rejected: response.rejected.filter((rejection) => rejection.id === action.id) };
  }

  /**
   * Advance the client's HLC clock for a local event and return the
   * freshly-minted HLC string. The draft planner stamps every leaf it builds
   * from it.
   */
  freshHlc(): string {
    return localEvent(this.clock);
  }

  /** Mint a fresh Update id: the id seam the committer's operations consume. */
  generateUpdateId(): string {
    return generateId("u");
  }

  /**
   * Merge a remote HLC into the client's clock. Called from the
   * inbound-Action path so the next local event is guaranteed
   * monotonic against the server's authoritative HLC. Best-effort:
   * any failure (malformed, or more than 120s ahead) is swallowed so
   * the storage materialization still happens. Only the Action HLC is
   * merged; leaves come from this client's own clock (at or below the
   * Action HLC) and `duplicate()` copies them verbatim.
   */
  private mergeRemoteHLC(remoteHlc: string): void {
    try {
      receiveRemoteHLC(this.clock, remoteHlc);
    } catch {
      // ignore — see comment above
    }
  }

  /** `GET /entities/:id` — read a materialized entity. */
  async getEntity(id: string): Promise<EntityResponse | null> {
    const url = `${this.serverUrl}${entityPath(id)}`;
    const { response, text } = await exchange(this.fetchImpl, url, {
      method: "GET",
      headers: this.authHeaders(),
    });

    if (response.status === 404) return null;
    if (!response.ok) throw httpError(response, "getEntity", text);
    return parseJsonBody<EntityResponse>(text, "getEntity");
  }

  /**
   * `POST /entities/query` — query entities by model.
   *
   * A filter that compares a defaulted field's value but never its absence
   * produces a non-fatal warning on the `onRegistryViolation` channel (the
   * query still runs; a filter never applies a default on the caller's
   * behalf). Fatal violations keep throwing before any network call.
   */
  async queryEntities(model: string, opts: QueryOptions = {}): Promise<EntityQueryResponse> {
    if (opts.filter !== undefined) {
      const violations = this.registry.validateFilter(model, opts.filter);
      if (violations.length > 0) {
        this.emitRegistryViolations(violations, { direction: "outbound" });
        throw new EntityValidationError(violations);
      }
      const warnings = this.registry.filterWarnings(model, opts.filter);
      if (warnings.length > 0) {
        this.emitRegistryViolations(warnings, { direction: "outbound" });
      }
    }
    return requestJson<EntityQueryResponse>(
      this.fetchImpl,
      `${this.serverUrl}${entityQueryPath()}`,
      {
        method: "POST",
        headers: this.authHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({
          model,
          filter: opts.filter,
          limit: opts.limit,
          offset: opts.offset,
        }),
      },
      "queryEntities",
    );
  }

  /**
   * `POST /functions/:name` — invoke a deployed function by name.
   *
   * The low-level call behind `client.functions.<name>`. `input` is the JSON
   * body; an absent one sends `{}` so a no-params function takes no argument.
   *
   * A rejected commit (`422 rejected`) is the write path's answer: it throws
   * the same {@link ActionRejectedError} a rejected Action batch does, with
   * the server's `{id, reason, details?}` rejection list. Every other failure
   * is a {@link FunctionCallError} built from the response envelope.
   */
  async invokeFunction<O = unknown>(
    name: string,
    input?: unknown,
    options: FunctionCallOptions = {},
  ): Promise<FunctionCallResult<O>> {
    const headers = this.authHeaders({ "content-type": "application/json" });
    if (typeof options.idempotencyKey === "string") {
      headers["idempotency-key"] = options.idempotencyKey;
    }
    const { response, text } = await exchange(
      this.fetchImpl,
      `${this.serverUrl}${invokeFunctionPath(name)}`,
      { method: "POST", headers, body: JSON.stringify(input ?? {}) },
    );
    type FunctionBody = {
      result?: O;
      replayed?: unknown;
      error?: string;
      rejected?: readonly ActionRejection[];
    };
    const body: FunctionBody = tryParseJson<FunctionBody>(text) ?? {};
    if (response.status === 422 && body.error === "rejected") {
      throw new ActionRejectedError(body.rejected ?? []);
    }
    if (!response.ok) {
      throw new FunctionCallError(response.status, body);
    }
    return { result: body.result as O, replayed: body.replayed === true };
  }

  /**
   * Read a materialized entity from the local storage adapter.
   *
   * This is the read path the storage layer exposes — for client-driven
   * reads (e.g., rendering), prefer this over `getEntity` to avoid a
   * network round trip.
   */
  async readLocalEntity(id: string): Promise<Entity | null> {
    await this.hydrateReplica();
    return readReplicaRow(this.replica, id);
  }

  /**
   * The entity's history from the local Action log, newest first.
   *
   * One event per Action that touched the entity, each carrying the actor,
   * HLC, GSN, the entity's Update methods, and the field positions the
   * Action moved in the conflict view's diff vocabulary. Newest first;
   * `limit` / `beforeGsn` page backwards through it.
   *
   * A just-saved local edit is absent until its echo lands: local Actions
   * are applied optimistically but are not appended to the log until the
   * server returns them with a GSN. The read is bounded by whatever the
   * local log holds, so a compacted log starts at its oldest surviving
   * Action.
   */
  async history(options: HistoryOptions): Promise<readonly HistoryEvent[]> {
    return readEntityHistory(this.storage.actions, options);
  }

  /**
   * The entity's materialized row as of one Action, applying the local log
   * through and including it. `null` when the log holds no such Action for
   * the entity, or when applying never produced a row at that point (a
   * `patch` or `delete` with no earlier base).
   *
   * A tombstoned row keeps its fields and its `deleted_hlc`; this is the
   * row the log materializes, which is what a restore UI starts from.
   */
  async replay(options: ReplayOptions): Promise<Entity | null> {
    return replayEntity(this.storage.actions, options);
  }

  /**
   * Reconcile the local `membership` rows against the cache and read
   * every referenced entity the client lacks from the server (#475).
   * Runs automatically after catch-up and on a live membership put; this
   * surface exposes it for callers that want to await or force a pass.
   * Concurrent calls coalesce into one pass plus one queued re-check.
   */
  async backfill(): Promise<void> {
    await this.hydrateReplica();
    // `close()` aborts every read this pass would issue, and a pass entered
    // after it can only write through an adapter that is already closed.
    if (this.abortController.signal.aborted) return;
    await this.backfillRunner.run();
    if (this.abortController.signal.aborted) return;
    await this.persistReplica();
  }

  /**
   * Bring {@link replica} up to date: the persisted record, the action-log
   * tail after its watermark, and the durable outbox overlay. Idempotent and
   * safe to await from any caller; the sync lifecycle hydrates lazily, so an
   * engine reading the replica directly should await this first.
   */
  async hydrateReplica(): Promise<void> {
    this.replicaHydration ??= this.loadReplica();
    return this.replicaHydration;
  }

  /** Whether {@link hydrateReplica} has completed; a synchronous read may run. */
  isReplicaHydrated(): boolean {
    return this.replicaHydrated;
  }

  /** What the last hydration read, and how long it took; `null` before it runs. */
  get replicaLoad(): ReplicaLoadReport | null {
    return this.replicaLoadReport;
  }

  /** The materialized set's size, type counts, journal depth, and position. */
  get replicaStats(): ReplicaStats {
    return this.replica.stats();
  }

  /**
   * Persist {@link replica}'s record as the durable fast path for hydration.
   * Saves are serialized. While a scope eviction is in flight the durable
   * base is the union of the resident rows and the captured full record, so
   * leaving a group frees memory without losing the rows from the durable
   * fast path.
   */
  async persistReplica(): Promise<void> {
    const save = this.replicaSaveChain.then(() => this.writeReplicaRecord());
    // A failed save must not poison the chain; the caller still sees the error.
    this.replicaSaveChain = save.catch(() => {});
    return save;
  }

  private async writeReplicaRecord(): Promise<void> {
    const savedActions = this.replicaActionsSinceSave;
    let record = this.replica.toRecord();
    if (this.evictedGroupIds.size > 0 || this.evictedBackup !== null) {
      const durable = this.evictedBackup ?? (await this.storage.replica.load());
      if (durable !== null) record = withRetainedRows(record, durable);
    }
    await this.storage.replica.save(record);
    this.replicaActionsSinceSave -= savedActions;
    this.evictedBackup = null;
  }

  /**
   * A durable Action landed: count it toward the next save and arm the
   * interval. A burst saves at the count boundary; an idle client saves at
   * the interval, so the log tail stays bounded without a write per Action.
   */
  private noteReplicaMutation(): void {
    this.replicaActionsSinceSave += 1;
    if (this.replicaSaveEvery > 0 && this.replicaActionsSinceSave >= this.replicaSaveEvery) {
      this.clearReplicaSaveTimer();
      this.requestReplicaSave();
      return;
    }
    this.armReplicaSaveTimer();
  }

  /**
   * Coalesce automatic saves: a burst past the action threshold queues one
   * follow-up, never one full-record write per Action.
   */
  private requestReplicaSave(): void {
    if (this.replicaSaveInFlight) {
      this.replicaSavePending = true;
      return;
    }
    this.replicaSaveInFlight = true;
    void this.persistReplica()
      .catch(logReplicaSaveError)
      .finally(() => {
        this.replicaSaveInFlight = false;
        if (!this.replicaSavePending) return;
        this.replicaSavePending = false;
        this.requestReplicaSave();
      });
  }

  private armReplicaSaveTimer(): void {
    if (
      !Number.isFinite(this.replicaSaveIntervalMs) ||
      this.replicaSaveIntervalMs <= 0 ||
      this.replicaSaveTimer !== null
    ) {
      return;
    }
    this.replicaSaveTimer = this.platform.timers.setTimeout(() => {
      this.replicaSaveTimer = null;
      if (this.replicaActionsSinceSave === 0) return;
      this.requestReplicaSave();
    }, this.replicaSaveIntervalMs);
  }

  private clearReplicaSaveTimer(): void {
    if (this.replicaSaveTimer === null) return;
    this.platform.timers.clearTimeout(this.replicaSaveTimer);
    this.replicaSaveTimer = null;
  }

  private async loadReplica(): Promise<void> {
    const started = this.platform.monotonicNow();
    const record = await this.storage.replica.load();
    if (record !== null) this.replica.load(record);
    const tail = await this.storage.actions.readTail(record?.position ?? 0);
    if (this.writingStore() && tail.length > 0) {
      // The log append and the row-store write are separate durable writes, so
      // a crash can leave the log ahead of the store. The writer repairs that
      // gap before it applies the tail, so no published revision outruns the
      // components it names (#970). Re-applying an already-applied Update is a
      // no-op under the store's merge rule.
      const last = tail[tail.length - 1];
      await this.storage.entities.writeComponents(
        tail.flatMap((entry) =>
          entry.added.map((update) => ({
            update,
            gsn: entry.action.gsn,
            hlc: entry.action.hlc ?? this.freshHlc(),
          })),
        ),
        last === undefined ? undefined : { appliedPosition: last.position },
      );
    }
    for (const entry of tail) {
      this.noteSeededAction(entry.action);
      this.replica.ingest(entry.action, entry.added, entry.position);
    }
    const outbox = await this.storage.outbox.list();
    let outboxEntries = 0;
    for (const entry of outbox) {
      if (entry.status === "pending" || entry.status === "acknowledged") {
        this.replica.optimistic(entry.action);
        outboxEntries += 1;
      }
    }
    this.replicaHydrated = true;
    this.evictedGroupIds.clear();
    this.evictedBackup = null;
    // A seeded base outlives the session: without its bound, a restart would
    // let a re-delivered `put` inside the seed's window regress the row.
    for (const [groupId, cursor] of await this.storage.cursors.records()) {
      if (cursor.through !== undefined) this.seededThrough.set(groupId, cursor.through);
    }
    const stats = this.replica.stats();
    this.replicaLoadReport = {
      durationMs: this.platform.monotonicNow() - started,
      recordEntities: record?.entries.length ?? 0,
      tailEntries: tail.length,
      tailActions: tail.reduce((count, entry) => count + entry.added.length, 0),
      outboxEntries,
      position: stats.position,
      revision: stats.revision,
    };
  }

  /**
   * Re-read the durable base after scope eviction removed rows the new scope
   * wants back. The captured full record (or the persisted one) carries the
   * evicted rows; the tail after its position brings it current.
   */
  private async restoreEvictedReplica(): Promise<void> {
    await this.persistReplica();
    const record = await this.storage.replica.load();
    if (record !== null) {
      this.replica.load(record);
      for (const entry of await this.storage.actions.readTail(record.position)) {
        this.replica.ingest(entry.action, entry.added, entry.position);
      }
    } else {
      this.replica.load({ ...this.replica.toRecord(), position: 0, revision: 0, entries: [] });
      for (const entry of await this.storage.actions.readTail(0)) {
        this.replica.ingest(entry.action, entry.added, entry.position);
      }
    }
    for (const entry of await this.storage.outbox.list()) {
      if (entry.status === "pending" || entry.status === "acknowledged") {
        this.replica.optimistic(entry.action);
      }
    }
    this.evictedGroupIds.clear();
    this.evictedBackup = null;
  }

  /** Apply the subscription's group scope to the materialized set. */
  private applyReplicaScope(groupIds: readonly string[]): void {
    const next = new Set(groupIds);
    for (const previous of this.replicaScope) {
      if (!next.has(previous)) this.evictedGroupIds.add(previous);
    }
    const rejoining = [...next].some((groupId) => this.evictedGroupIds.has(groupId));
    this.replicaScope = next;

    if (!this.replicaHydrated) {
      void this.hydrateReplica().then(() => this.applyReplicaScope([...this.replicaScope]));
      return;
    }
    if (rejoining) {
      const restore = this.replicaScopeChain
        .then(() => this.restoreEvictedReplica())
        .then(() => this.evictUnsubscribedRows())
        .catch(logReplicaSaveError);
      this.replicaScopeChain = restore;
      return;
    }
    this.evictUnsubscribedRows();
  }

  /**
   * Drop resident rows no subscribed group can reach. The full record is
   * captured first so the next save keeps the durable base complete.
   */
  private evictUnsubscribedRows(): void {
    const groups = [...this.replicaScope];
    const ids = evictableRowIds(this.replica, groups);
    if (ids.length === 0) return;
    for (const groupId of scopeEvictedGroupIds(this.replica, groups)) {
      this.evictedGroupIds.add(groupId);
    }
    this.evictedBackup = mergeReplicaRecords(this.evictedBackup, this.replica.toRecord());
    this.replica.evict(ids);
    this.requestReplicaSave();
  }

  /**
   * Tear down all subscriptions and timers. After `close()` the client is
   * unusable; create a new one with `createClient`.
   *
   * Requests still in flight are aborted rather than left to finish: one whose
   * response has not arrived applies no rows and marks no outbox entry
   * acknowledged, and the `AbortError` reaches the caller — a `write()` rejects
   * with it and its outbox entry stays `pending`. Abort cannot retract work
   * already past the fetch, and the final replica save below still runs, so a
   * clean teardown does not lose local writes.
   *
   * Local teardown only: it cancels pending presence writes and drops the
   * observed peers, and deliberately sends no presence leave, because a
   * transient remount must not broadcast an absence. An app that knows the tab
   * is going away calls `client.presence.leave({ keepalive: true })` from its
   * own unload handler before closing, and a `keepalive` post is the one
   * request this method leaves on the wire.
   */
  close(): void {
    // The host's source outlives the client only if it keeps the listener.
    this.unsubscribeLifecycle?.();
    this.unsubscribeLifecycle = null;
    // A closed client is not a candidate for the store: going away is what
    // hands the claim to whichever tab is queued for it.
    this.unsubscribeCoordination?.();
    this.unsubscribeCoordination = null;
    this.coordination.release();
    this.parkReason = null;
    // Stop timers and in-flight retries first: no flush should start while
    // the rest of the client is tearing down.
    this.flushScheduler.stop();
    this.clearReplicaSaveTimer();
    if (this.replicaHydrated && this.replicaActionsSinceSave > 0) this.requestReplicaSave();
    this.clearReconnectTimer();
    if (this.activeSub) {
      this.cancelSubscription(this.activeSub);
    }
    // A parked loop is waiting on a wake that is never coming.
    this.resolveParkWake();
    // Abort last, so `sub.cancelled` is already set: the reconnect loop's catch
    // then returns instead of arming a reconnect against a torn-down client.
    this.abortController.abort();
    this.stateMachine.transition("offline");
    this.subscriptions.close();
    this.presenceRuntime.reset();
    this.presenceRuntime.close();
  }

  // -------------------------------------------------------------------------
  // TextDocument (causal-tree field type)
  // -------------------------------------------------------------------------

  /**
   * Open (or get) the TextDocument for a given entity id.
   *
   * The TextDocument is a per-(docId, actor) singleton. Calling `open`
   * twice with the same args returns the same instance; the document's
   * DocState, pendingActions queue, and event listeners all persist.
   *
   * The returned TextDocument is NOT auto-wired to the SSE stream. To
   * pipe incoming Actions into the document, call `doc.applyActions()`
   * from your own SSE/catchUp handler:
   *
   * ```ts
   * const doc = client.textDocument('doc_demo');
   * client.subscribe(groupIds, (ev) => {
   *   if (ev.type === 'data') doc.applyActions([ev.action]);
   * });
   * ```
   *
   * `docModel` is the model the document is committed under. Omit it for a
   * raw document (`text_document`); pass the declared document model's name
   * when opening a schema-declared document by hand.
   */
  textDocument(docId: string, docModel?: string): TextDocument {
    return this.textDocumentRegistry.open({ docId, actorId: this.actorId, docModel });
  }

  /**
   * Return the `TextDocument` for a schema-declared document entity, bound
   * to the client's write path so local edits self-flush. `docModel` is the
   * document model; pass the name the schema registers it under. Does not
   * read or pin the row: hydrate it from the
   * document's `content` / `version`.
   *
   * Deliberately separate from {@link textDocument}: the low-level API
   * keeps its manual `client.write(doc.pendingActions())` contract
   * (which also leaves the 250ms pending window the conflict sweep
   * needs), while this opener flushes itself.
   */
  openDerivedTextDocument(docId: string, docModel: string): TextDocument {
    const doc = this.textDocumentRegistry.open({ docId, actorId: this.actorId, docModel });
    doc.setSubmit((action) => this.write([action]));
    return doc;
  }

  /**
   * Build the wire Update(s) for a single relationship write: an `ebb/link`
   * merge on the source row, one presence leaf per added edge and one
   * tombstone per removed one, with a one-cardinality move carried as one
   * Update. `currentTargets` is the live set a `replace` or a move diffs
   * against.
   *
   * Pointer values may be a string id or an entity-shape object
   * (anything with a string `.id`); both are normalized to the id at
   * write time. Anything else is rejected with `EntityValidationError`.
   *
   * The client owns the clock and the id space, so the caller supplies only
   * the row it is writing. Permission enforcement does not happen here:
   * `write()` runs the shared local permission pass
   * ({@link collectPermissionViolations}) over every Update before enqueuing,
   * and the server remains the trust boundary.
   */
  buildRelationshipWrite(
    opts: Omit<BuildRelationshipWriteOptions, "hlc">,
  ): BuildRelationshipWriteResult {
    return buildRelationshipWriteFree(this.registry, { hlc: () => this.freshHlc(), ...opts });
  }

  // -------------------------------------------------------------------------
  // Subscription loop & reconnect
  // -------------------------------------------------------------------------

  private async runSubscriptionLoop(sub: ActiveSubscription): Promise<void> {
    // One loop per subscription, ever. A park and a wake only ever release
    // the wait an existing loop is on (`parkConnection`, `wakeFromLifecycle`),
    // so this makes the count a fact rather than an argument about which
    // interleavings a wake can land in.
    if (sub.looping) return;
    sub.looping = true;
    try {
      // The claim belongs here rather than in the constructor: `subscribe` is
      // where a client declares it wants a live feed, so it is exactly when to
      // ask to be the instance that writes what it feeds on. The drain waits for
      // the answer, so its first connect already sees it. A client that is
      // already the writer — the single-peer default, or a promotion — has
      // nothing to ask and gains no tick here.
      const claim = this.claimStore();
      if (claim !== null) {
        await claim;
        if (sub.cancelled) return;
      }
      await this.drainUntilCancelled(sub);
    } finally {
      sub.looping = false;
    }
  }

  private async drainUntilCancelled(sub: ActiveSubscription): Promise<void> {
    // The first connect follows the caller's handshake (or none); every
    // iteration after it is a reconnect, where the membership may have moved
    // while the stream was gone.
    let reconnect = false;
    while (!sub.cancelled) {
      const outcome = await this.connectAndDrain(sub, reconnect);
      reconnect = true;
      if (sub.cancelled || outcome.kind === "cancelled") return;
      if (outcome.kind === "no-stream") return;
      // A park spends no attempt and arms no timer: either the host has told
      // us its timers may not run or this instance is not the store's writer,
      // so the wait is a wake's, not the backoff's. The rest of the condition
      // is a park that landed while this drain was returning: its `finally`
      // already closed the stream, so nothing else would stop the loop from
      // arming a backoff under it.
      if (outcome.kind === "parked" || this.parkReason !== null || !this.writingStore()) {
        await this.waitForParkEnd();
        continue;
      }
      // A wake that found the drain already gone runs the reconnect path in
      // place rather than opening a second stream beside this loop.
      if (this.lifecycleWaking) {
        this.lifecycleWaking = false;
        reconnect = true;
        continue;
      }
      // Hand off to the backoff state machine. The loop only re-enters
      // after `scheduleReconnect`'s timer fires (or never, if we've
      // exceeded the attempt cap). This prevents the previous bug where
      // `while (!sub.cancelled)` re-iterated synchronously after
      // `closeStream`, hammering the server instead of waiting out the
      // intended backoff.
      const result = this.scheduleReconnect(sub, outcome.reason);
      if (result === "giveup" || result === "cancelled") {
        // No later connect will run the checkpoint; let pending writes
        // reach the wire (and fail on their own) instead of hanging held.
        this.flushScheduler.release();
        return;
      }
      // Wait for the timer (resolved by the setTimeout callback, or
      // woken by `cancelSubscription` clearing the timer).
      await this.waitForReconnectTimer();
      // A lifecycle event clears the timer instead of firing it, so the wait
      // above can end with the app parked: the park is the wait now.
      if (this.parkReason !== null) await this.waitForParkEnd();
      // A park that landed between the drain and the arm above would otherwise
      // leave this timer armed under it. Clearing it unconditionally keeps the
      // invariant local to the wait: whoever armed the timer ends it here, on
      // every path out, so a suspended process is never holding the host's
      // keep-alive.
      this.clearReconnectTimer();
    }
  }

  /**
   * Open the live stream and drain it until it closes or errors. The stream is
   * always closed in `finally`. Does NOT schedule a reconnect — that's the
   * caller's responsibility.
   *
   * `reconnect` marks every connect after the subscription's first, which
   * runs the membership refresh in the rebase phase.
   */
  private async connectAndDrain(
    sub: ActiveSubscription,
    reconnect: boolean,
  ): Promise<DrainOutcome> {
    // A wake that arrived while nothing was draining runs the rebase phase
    // with the membership refresh, even if no stream had been up before: the
    // app may have been suspended for long enough that its groups moved.
    const refreshMembership = reconnect || (this.lifecycleWaking && this.handshakeRan);
    this.lifecycleWaking = false;
    try {
      // The rebase phase gates the wire so a pending Action cannot post
      // before it has been swept against the missed window (#309). The
      // pre-sync capture is taken first: once the window is applied the
      // optimistic rows the buffered writes produced are gone. The pass
      // id threads both the capture and the detection, so a second
      // reconnect captures afresh and its conflict pairs with its own
      // window's row.
      this.flushScheduler.hold();
      // A reader runs no rebase: the store it would sweep is the writer's, and
      // the first thing the sweep does is seed that store from a listing. It
      // holds the wire instead and waits for the promotion that makes it the
      // writer.
      if (!this.writingStore()) {
        this.recordPark("election");
        return PARKED;
      }
      const catchUpId = generateId("cu");
      try {
        await this.capturePreSyncSnapshots(catchUpId);
        // A membership change whose control event died with the stream is
        // reconciled here: the handshake is the authoritative group set, and
        // a gained group has to be in `sub.groupIds` before the rebase phase
        // seeds and drains it.
        if (refreshMembership && this.handshakeRan) {
          await this.refreshMembership();
          if (sub.cancelled) return { kind: "cancelled" };
        }
        await this.catchUpSubscribed(sub, catchUpId);
      } finally {
        // Detection has copied the pass's rows onto the conflict payload,
        // so the in-memory captures go as soon as the pass ends — even a
        // thrown pass drops them.
        this.preSyncCaptures.delete(catchUpId);
      }
      if (sub.cancelled) return { kind: "cancelled" };
      // Mid-catch-up park: keep the wire closed; the wake re-runs this
      // checkpoint from the top rather than posting into a lost network. A
      // writer demoted while catching up is a reader before it does anything
      // else, so it neither backfills nor releases the gate — the park holds
      // both until a promotion re-enters here.
      if (this.parkReason === "host") return PARKED;
      if (!this.writingStore()) {
        this.recordPark("election");
        return PARKED;
      }
      // A missed window can carry a membership row whose entity content
      // lives in another group's history, so reconcile before going live.
      void this.backfill();
      // Readiness checkpoint: catch-up is done and the conflict detection
      // pass has run, so pending entries may flush.
      this.flushScheduler.release();

      const cursor = await this.computeResumeCursor(sub);
      const stream = this.openStream({
        groupIds: sub.groupIds,
        cursor,
        actorId: this.actorId,
      });
      // No live subscription to keep: the catch-up above is this instance's
      // whole sync, so the caller's loop rests here.
      if (stream === null) return NO_STREAM;
      sub.stream = stream;
      this.stateMachine.transition("live");
      // The wake this connect was serving has now done its work.
      this.lifecycleWaking = false;

      // Reset backoff only after we've successfully received at least
      // one event from the server — opening the stream object is not
      // proof of a healthy connection (a factory can hand back a stream
      // whose first drain throws; the error surfaces only then).
      // Resetting on `transition("live")` used to defeat the attempt
      // cap (every iteration reset to 0 before `scheduleReconnect` could
      // increment past 1).
      let sawEvent = false;
      for await (const event of stream.events()) {
        if (sub.cancelled) break;
        // A park closed the stream from outside the iterator; nothing that is
        // still arriving belongs to this connection. The election is a park
        // too: an instance that stopped writing the store applies nothing.
        if (this.hostParked() || !this.writingStore()) break;
        if (!sawEvent) {
          this.reconnectAttempt = 0;
          sawEvent = true;
        }
        await this.handleSSEEvent(event, sub);
      }
      if (this.hostParked() || !this.writingStore()) return PARKED;
      return sub.cancelled
        ? { kind: "cancelled" }
        : { kind: "ended", reason: "stream closed by server" };
    } catch (err) {
      return this.parkReason === "host" ? PARKED : { kind: "error", reason: errorMessage(err) };
    } finally {
      this.closeStream(sub);
    }
  }

  /**
   * Wait for the pending reconnect timer (if any) to fire or be cleared.
   * Resolves immediately if no timer is pending.
   */
  private clearReconnectTimer(): void {
    if (this.reconnectTimer === null) return;
    this.platform.timers.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  /** Release a loop parked in the backoff wait, so it re-reads its inputs. */
  private resolveReconnectWait(): boolean {
    const resolve = this.reconnectTimerResolve;
    if (resolve === null) return false;
    this.reconnectTimerResolve = null;
    resolve();
    return true;
  }

  private waitForReconnectTimer(): Promise<void> {
    if (!this.reconnectTimer) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.reconnectTimerResolve = resolve;
    });
  }

  // -------------------------------------------------------------------------
  // App lifecycle (#983)
  // -------------------------------------------------------------------------

  /**
   * The client behind {@link applyLifecycleEvent}: the scheduler's immediate
   * flush, the awaited replica save, the park, and the wake. Nothing here
   * reads the host, so the mapping stays a pure function of the event.
   */
  private lifecycleActions(): LifecycleActions {
    return {
      park: () => this.recordLifecyclePark(),
      // Through the scheduler, not the outbox: `flushNow` bypasses the
      // debounce but still settles the `write()` callers already queued on it.
      flush: () => this.flushScheduler.flushNow(),
      persist: () => this.persistReplica(),
      stillParked: () => this.parkReason === "host",
      sleep: () => this.parkForLifecycle(),
      wake: (options) => this.wakeFromLifecycle(options),
    };
  }

  /**
   * Record why the connection is parked. A host suspension outranks an
   * election park while both apply: the host's wake is the one that reopens the
   * stream.
   */
  private recordPark(reason: ParkReason): void {
    if (this.parkReason === "host") return;
    this.parkReason = reason;
  }

  /** Whether the host has suspended the app. A method, so a park recorded
   * across an `await` is not folded away by the type checker. */
  private hostParked(): boolean {
    return this.parkReason === "host";
  }

  /**
   * Record that the host reports the app as away, as the event arrives.
   *
   * Only the intent: the gate is held and the loop parked once the flush and
   * the save have run, so a host that freezes the process the moment its
   * listener returns still gets its writes. A wake clears the intent without
   * an await in between, which is why it can never be lost behind them.
   */
  private recordLifecyclePark(): void {
    this.recordPark("host");
  }

  /**
   * Stop the live stream and hold the wire until the app runs again.
   *
   * Closing the stream is not a failure, so nothing here counts an attempt or
   * arms a timer: a suspended process may never run one. The flush gate stays
   * closed for `offline` as well as `suspend`, because a process with no
   * network has nowhere to post to and a retry it cannot run would only make
   * the outbox look stuck.
   *
   * The election parks through this same shape (#985): a demoted writer closes
   * its stream and holds its wire with no attempt spent, and the loop it left
   * waits on whichever wake is coming.
   */
  private parkForLifecycle(): void {
    this.recordPark("host");
    this.parkConnection();
  }

  /**
   * The mechanical half of a park, shared by the host's suspension and the
   * election's (#985): hold the wire, close the stream, arm nothing, and end the
   * wait the loop is on so it re-reads whether its park still applies.
   *
   * Which park this is lives in `parkReason`, not here: the two are the same
   * connection state seen from different sides, and only the wake differs.
   */
  private parkConnection(): void {
    this.flushScheduler.hold();
    const sub = this.activeSub;
    // No subscription, nothing to park: a client that never subscribed still
    // saves its replica on suspend, which the caller has already done.
    if (sub === null || sub.cancelled) return;
    this.stateMachine.transition("reconnecting");
    // Unconditional: this park only runs while the intent it was recorded
    // with is still set (`stillParked`), so there is no wake's stream to
    // spare — a client that came back and went away again closes what the
    // wake opened.
    this.closeStream(sub);
    // Unconditional, because a park can land while the loop waits on its
    // reconnect timer — the stream is already closed then, and leaving the
    // timer armed would keep the suspension spending the host's keep-alive and
    // the timer firing into a loop nobody is waiting for.
    this.clearReconnectTimer();
    this.resolveReconnectWait();
    this.resolveParkWake();
  }

  /**
   * Run the reconnect path again, from the computed resume cursor.
   *
   * The loop is re-entered rather than re-implemented: the wake only chooses
   * which door it comes back through — a parked loop, a drain that was already
   * gone, or a subscription that has never run — and the rebase phase, its
   * handshake refresh, its catch-up and its conflict sweep are the same code
   * a transport failure runs. Choosing the loop that already exists is what
   * keeps it to one: a drain returns to the top of the loop it is inside, a
   * parked or backing-off loop is released from the wait it is on, and only a
   * subscription with no loop at all gets one started here.
   *
   * That is also why a suspension spends none of the attempt budget:
   * `reconnectAttempt` is reset by a received event, so a client that was live
   * before the suspension keeps its full budget after it.
   */
  private wakeFromLifecycle(options: WakeOptions): void {
    const sub = this.activeSub;
    if (sub === null || sub.cancelled) {
      // Nothing to wake: the caller unsubscribed while the app was away, or a
      // host that never subscribed reported a transition the client never
      // acted on. Neither is a reason to run a catch-up.
      const wasSuspended = this.parkReason === "host";
      this.parkReason = null;
      // Only the writer gets its wire back: a reader has the streamless path
      // instead, and an open gate there is a post to `/sync/actions`.
      if (wasSuspended && this.writingStore()) this.flushScheduler.release();
      return;
    }
    // Recorded before anything below can return, so a park that is still
    // waiting on its flush and save re-reads it and stands down.
    this.parkReason = null;
    if (this.stateMachine.state !== "live") this.stateMachine.transition("connecting");
    this.lifecycleWaking = options.handshake;
    // A wake owns the loop's next wait: a backoff timer left armed would fire
    // into the connection this wake is about to reopen.
    this.clearReconnectTimer();
    // Either park is over, because the app is running again. An instance that
    // lost the election while the app was away is a reader now, and the early
    // checkpoint below is what keeps it from reopening a stream.
    // The wake releases the loop that already exists rather than starting one
    // beside it: a parked loop and a loop waiting out the backoff each have a
    // wait to resolve, and the released loop re-reads `lifecycleWaking` and
    // reconnects in place. Only a subscription with no loop at all — a wake
    // after a `null` stream, or after the attempt cap — starts one here.
    if (this.resolveParkWake()) return;
    if (this.resolveReconnectWait()) return;
    if (sub.looping) return;
    void this.runSubscriptionLoop(sub);
  }

  // -------------------------------------------------------------------------
  // One writer per store (#985)
  // -------------------------------------------------------------------------

  /**
   * Ask the election for this store, once per client at a time and only when
   * the answer is not already known.
   *
   * The single-peer default, and a reader that has just been promoted, already
   * report themselves the writer, so they ask nothing and — this is what keeps
   * the default path tick for tick what it was — await nothing either. A refused
   * claim is not an error: the election keeps this instance queued for the
   * promotion, and the drain parks it as a reader meanwhile.
   */
  private claimStore(): Promise<void> | null {
    if (this.claiming !== null) return this.claiming;
    if (this.coordination.active()) return null;
    this.claiming = this.coordination.claim().then(
      () => {
        this.claiming = null;
      },
      (err: unknown) => {
        // A broken election is not a broken client: it leaves this instance a
        // reader, which is the safe direction for a store a peer may be writing.
        this.claiming = null;
        logClaimError(err);
      },
    );
    return this.claiming;
  }

  /**
   * The caller's factory with the election in front of it: a reader answers
   * `null`, which is `LiveStreamFactory`'s way of saying this instance runs no
   * stream (#982). Nothing below this line changes for an instance that is the
   * writer, so a client with the single-peer default opens exactly what it
   * always did.
   */
  private openStream(options: StreamOpenOptions): LiveStream | null {
    return this.writingStore() ? this.streamFactory.open(options) : null;
  }

  /**
   * Take over the stream this instance may already have.
   *
   * Promotion is the reconnect path with a different reason, not a second one:
   * this instance keeps the replica it has, the same subscription, the same
   * group cursors and the same outbox. The loop is released or started exactly
   * as a lifecycle wake releases or starts it, so the catch-up, the membership
   * refresh and the conflict sweep are the code a transport failure already
   * runs, and the stream resumes from the cursor the last write published
   * (ADR 0004 point 8). No baseline, no log replay.
   */
  private promoteToWriter(): void {
    // A promotion ends an election park and only that: an instance the host has
    // suspended stays parked until the host's own wake arrives, and that wake
    // re-reads the election before it reopens anything.
    if (this.parkReason === "host") return;
    this.parkReason = null;
    const sub = this.activeSub;
    // Nothing to reopen. A promotion has made this instance the writer, so its
    // outbox may flush even with no stream to run; the gate a park left closed is
    // this instance's to open again.
    if (sub === null || sub.cancelled) {
      this.flushScheduler.release();
      return;
    }
    if (this.stateMachine.state !== "live") this.stateMachine.transition("connecting");
    // The wake flag, not a second one: a promotion re-runs the same reconnect,
    // so it wants the same membership refresh a wake asks for.
    this.lifecycleWaking = true;
    if (this.resolveParkWake()) return;
    if (this.resolveReconnectWait()) return;
    if (sub.looping) return;
    void this.runSubscriptionLoop(sub);
  }

  /**
   * Stop writing this store without treating it as a failure.
   *
   * A writer that lost the election parks through the same shape a suspension
   * uses — stream closed, wire held, no attempt spent, no timer armed — because
   * for the connection the two are the same fact. What differs is what the
   * wait is for, and `parkReason` is what records it.
   */
  private demoteToReader(): void {
    this.recordPark("election");
    this.parkConnection();
  }

  /**
   * Wait for whichever park applies, and for none when one has already ended:
   * the host's resume ends both, a promotion ends an election park, and a loop
   * released a microtask after its stream closed must read its inputs again
   * rather than arm a resolver nobody is left to call.
   *
   * Stopping because this instance is not the writer is a park even when no
   * demotion was delivered: a reader that walked to its checkpoint is waiting
   * for the same promotion.
   */
  private waitForParkEnd(): Promise<void> {
    if (this.parkReason === null && !this.writingStore()) this.recordPark("election");
    if (this.parkReason === null) return Promise.resolve();
    return this.waitForParkWake();
  }

  private waitForParkWake(): Promise<void> {
    return new Promise<void>((resolve) => {
      this.parkWakeResolve = resolve;
    });
  }

  private resolveParkWake(): boolean {
    const resolve = this.parkWakeResolve;
    if (resolve === null) return false;
    this.parkWakeResolve = null;
    resolve();
    return true;
  }

  /**
   * Whether this instance may run a stream at all. The election answers it, not
   * this client's own park: a client that is awake, was never demoted and has
   * lost the election still must not open a stream the winner already owns.
   */
  private writingStore(): boolean {
    return this.coordination.active();
  }

  /**
   * Pull every missed Action for each subscribed group before the live
   * stream opens, and surface each to the subscription's `onEvent` so a
   * consumer (e.g. a causal-tree document) observes the same events it
   * would have live. `_applyAction` removes this client's own echoes as
   * usual; once the window has drained, one `detectConflicts` pass moves
   * every concurrent buffered write to Conflicts — before the checkpoint
   * releases the flush.
   */
  private async catchUpSubscribed(sub: ActiveSubscription, catchUpId: string): Promise<void> {
    const missed: Action[] = [];
    // Seed the groups whose view the log cannot describe before any page is
    // requested: the seed publishes `cursor(G) = W`, which is exactly where
    // the catch-up below then starts.
    for (const groupId of sub.groupIds) {
      await this.bootstrapGroupListing(groupId);
    }
    for (const groupId of sub.groupIds) {
      // First page: let `catchUp` pick up from the durable cursor.
      let offset: number | undefined;
      for (;;) {
        const result = await this.catchUp(groupId, offset);
        for (const action of result.actions) {
          missed.push(action);
          this.emitToSubscriber(sub, { type: "data", action });
        }
        if (result.upToDate || result.nextOffset === null) break;
        // Never re-request the same page: a server that reports progress
        // it did not make must not spin the reconnect loop.
        if (offset !== undefined && result.nextOffset <= offset) break;
        offset = result.nextOffset;
      }
    }
    // Detection runs once over the whole missed window, after every page
    // has drained. An entry that arrived mid-pagination is still buffered
    // (the gate holds it), so one pass covers it; a `write()` after this
    // point is live and converges without detection.
    await this.outbox.detectConflicts(missed, catchUpId);
  }

  /**
   * The highest server sequence the client can claim to have applied,
   * stamped as a buffered write's `basedOnGsn`.
   *
   * The minimum non-zero applied cursor across the subscribed groups:
   * the client does not know which group carries a subject, and too low a
   * base only surfaces extra conflicts. A subscribed group with no cursor
   * yet contributes nothing, so the base is `0` until the first cursor
   * lands. With no group subscribed, fall back to the global maximum so a
   * write authored before subscribing is not spuriously concurrent.
   */
  private appliedBaseGsn(): number {
    const sub = this.activeSub;
    if (sub !== null && sub.groupIds.length > 0) {
      const cursors = sub.groupIds
        .map((groupId) => this.groupCursors.get(groupId) ?? 0)
        .filter((cursor) => cursor > 0);
      return cursors.length === 0 ? 0 : Math.min(...cursors);
    }
    return Math.max(0, ...this.groupCursors.values());
  }

  /**
   * Capture the row behind every buffered local write before the missed
   * window is applied, under this pass's `catchUpId`. Only `pending` /
   * `acknowledged` / `conflicted` entries are at risk — a rejected entry
   * never reaches the wire. Best-effort: a store read failure captures
   * nothing rather than breaking the loop.
   */
  private async capturePreSyncSnapshots(catchUpId: string): Promise<void> {
    try {
      await this.outbox.rehydrate();
    } catch {
      return;
    }
    const atRisk = new Set<string>();
    for (const entry of this.outbox.unrejected()) {
      for (const entityId of subjectIds(entry.action)) atRisk.add(entityId);
    }
    const captured = new Map<string, Entity>();
    for (const entityId of atRisk) {
      const row = await this.storage.entities.get(entityId);
      if (row !== null) captured.set(entityId, row);
    }
    this.preSyncCaptures.set(catchUpId, captured);
  }

  /**
   * Invoke the subscription's `onEvent` with error isolation, so one
   * throwing handler cannot break the read loop.
   */
  private emitToSubscriber(sub: ActiveSubscription, event: SSEEvent): void {
    try {
      sub.onEvent(event);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("[SyncClient] onEvent handler threw:", err);
    }
  }

  private async handleSSEEvent(event: SSEEvent, sub: ActiveSubscription): Promise<void> {
    // All data events are appended to storage so the durable row store and
    // callers' reads see them.
    if (event.type === "data") {
      // The server emits one SSE event per Action (push_action is per-action
      // in the GenServer cast), so each event carries exactly one action. Use
      // any group id from the subscription; storage cursors aren't
      // group-scoped but the SSE event doesn't carry the group id, so we
      // pick the first subscribed group.
      const groupId = sub.groupIds[0];
      await this._applyAction(event.action, groupId);
      if (isMembershipPut(event.action)) void this.backfill();
      if (event.action.gsn > 0) {
        for (const gid of sub.groupIds) {
          const prev = this.groupCursors.get(gid) ?? 0;
          if (event.action.gsn > prev) this.groupCursors.set(gid, event.action.gsn);
        }
      }
    } else if (event.type === "control") {
      await this.handleControlEvent(event.control, sub);
    } else if (event.type === "presence") {
      // Before the subscriber sees the packet: one live subscription feeds
      // both the action path and `client.presence`.
      this.presenceRuntime.ingest(event.presence);
    }

    this.emitToSubscriber(sub, event);
  }

  private async handleControlEvent(control: ControlEvent, sub: ActiveSubscription): Promise<void> {
    if (control.groups_changed === true) {
      // A wake-up, not a delta (#734): re-handshake for the authoritative
      // group set and reconcile the live subscription with it.
      await this.refreshMembership();
      return;
    }
    if (!control.reconnect) return;
    const from = control.catchUpFrom;
    if (from === undefined) return;
    // Server told us our cursor is stale — close the current stream and
    // re-open after catching up.
    // eslint-disable-next-line no-console
    console.warn(`[SyncClient] server reports stale cursor; catching up from GSN ${from}`);
    for (const gid of sub.groupIds) {
      this.groupCursors.set(gid, from);
      // Persist the server's resume point too: the reconnect catch-up
      // reads the durable cursor first, and a client cursor ahead of the
      // server's must not shadow the window the server asked us to pull.
      await this.storage.cursors.set(gid, from);
    }
    // Force a stream restart by closing the current one; the loop will
    // pick the new cursor up on the next iteration.
    this.closeStream(sub);
  }

  private async computeResumeCursor(sub: ActiveSubscription): Promise<number> {
    // Prefer the per-group cursor cache (most recent from handshake /
    // catch-up / SSE receipt). Fall back to the subscription's initial
    // `fromGsn`.
    let max = 0;
    for (const gid of sub.groupIds) {
      const c = this.groupCursors.get(gid);
      if (c !== undefined && c > max) max = c;
    }
    if (max > 0) return max;
    return sub.fromGsn;
  }

  /**
   * Compute the next backoff delay and arm a timer. The result tells
   * the caller what to do next:
   *   - `"wait"`: timer armed, caller should `await` it before retrying
   *   - `"giveup"`: max attempts exceeded, caller should exit the loop
   *   - `"cancelled"`: subscription was cancelled, caller should exit
   *
   * This no longer closes the stream itself — `connectAndDrain` does
   * that in its `finally` block. The state transition to `"live"` is
   * already done by `connectAndDrain` after a successful open.
   */
  private scheduleReconnect(
    sub: ActiveSubscription,
    reason: string,
  ): "wait" | "giveup" | "cancelled" {
    if (sub.cancelled) return "cancelled";
    if (this.reconnectAttempt >= MAX_RECONNECT_ATTEMPTS) {
      // eslint-disable-next-line no-console
      console.error(`[SyncClient] giving up after ${MAX_RECONNECT_ATTEMPTS} reconnect attempts`);
      this.stateMachine.transition("offline");
      return "giveup";
    }
    const delay = backoffDelayMs(
      this.reconnectAttempt,
      this.reconnectInitialMs,
      this.reconnectMaxMs,
    );
    this.reconnectAttempt += 1;
    this.stateMachine.transition("reconnecting");
    // eslint-disable-next-line no-console
    console.warn(
      `[SyncClient] SSE ${reason}; reconnecting in ${delay}ms (attempt ${this.reconnectAttempt})`,
    );
    this.reconnectTimer = this.platform.timers.setTimeout(
      () => {
        this.reconnectTimer = null;
        const resolve = this.reconnectTimerResolve;
        this.reconnectTimerResolve = null;
        if (resolve) resolve();
        if (!sub.cancelled) {
          this.stateMachine.transition("connecting");
        }
      },
      delay,
      // The client is waiting to resume a live subscription and that wait is
      // the only work it has, so this timer keeps the host alive: an idle Node
      // process must stay up long enough to retry rather than exit.
      { keepAlive: true },
    );
    return "wait";
  }

  /**
   * Stop a subscription. A stale `sub` — one already replaced — is inert:
   * only the current active sub owns the shared reconnect timer, flush
   * gate, and connection state.
   *
   * `preserveSession` leaves the flush gate and connection state for the
   * replacement about to take over. Releasing the gate here would flush a
   * write parked by the old rebase before the new catch-up sweep (#309).
   */
  private cancelSubscription(sub: ActiveSubscription, preserveSession = false): void {
    sub.cancelled = true;
    this.closeStream(sub);
    if (sub !== this.activeSub) return;
    this.activeSub = null;
    this.clearReconnectTimer();
    this.resolveReconnectWait();
    // Wake a parked loop so it observes `sub.cancelled` and exits.
    this.resolveParkWake();
    if (preserveSession) return;
    // A plain unsubscribe ends the connection lifecycle: for the writer, no
    // catch-up is coming, so pending writes may flush again. A reader keeps its
    // wire closed — the store is the writer's — and a promotion is what opens it.
    if (this.writingStore()) this.flushScheduler.release();
    this.stateMachine.transition("offline");
  }

  // -------------------------------------------------------------------------
  // Incoming action application
  // -------------------------------------------------------------------------

  /**
   * Materialize a received Action in the storage adapter, validating
   * against the schema registry first. The single funnel for all
   * incoming actions (SSE and catch-up).
   *
   * Incoming violations default to **warn-and-log** rather than throw:
   * the server is the trust boundary, and forward-compat with peers
   * that may have fields the local schema doesn't know about is the
   * common case. The action still materializes regardless.
   *
   * After the action lands in the action log it is applied to the
   * replica, whose change listener wakes the results view and row watchers
   * (#512). The `storage.entities` shim keeps its materialize-on-read
   * contract for the remaining internal readers.
   */
  private async _applyAction(action: Action, groupId?: string): Promise<{ entityId: string }[]> {
    await this.hydrateReplica();
    const violations = this.registry.validateAction(action);
    if (violations.length > 0) {
      this.emitRegistryViolations(violations, { direction: "inbound" });
    }
    if (action.hlc !== undefined) {
      this.mergeRemoteHLC(action.hlc);
    }
    const delivered = await this.withoutAppliedUpdates(action);
    if (delivered.updates.length > 0) {
      const logged = await this.storage.actions.append(delivered);
      this.replica.ingest(logged.action, logged.added, logged.position);
      this.noteReplicaMutation();
    }
    // The single inbound receipt hook: an Action that matches a buffered
    // Outbox entry (with a server GSN) is this client's own echo, so the
    // entry is now proven canonical and can be removed. Runs after the
    // append so an outbox removal never outruns the action log.
    await this.outbox.matchEcho(action);
    // A server-accepted Action (`gsn > 0`) is proof the client is in sync
    // as of now; a local-only Action has no GSN and says nothing about the
    // server's view.
    if (action.gsn > 0) {
      this.statusController.markSynced();
    }
    const affected = action.updates.map((u) => ({ entityId: u.subject_id }));
    if (groupId !== undefined && action.gsn > 0) {
      const prev = await this.storage.cursors.get(groupId);
      if (prev === null || action.gsn > prev) {
        await this.storage.cursors.set(groupId, action.gsn);
      }
    }
    return affected;
  }

  /**
   * Drop the Updates of a delivered Action that its target row already
   * applied.
   *
   * A listing seed stamps each base `put` with the entity's true log
   * position, so the tail then re-delivers Actions at or below it. Applying
   * one would rewrite the row with an older state — a full-replacement
   * `put` above all — until (or unless) the Action that produced the newer
   * state arrives again. `patch` is left alone: it merges field by field by
   * HLC, so applying an older one cannot regress the row and can supply
   * content another group's stream never carried (#473).
   *
   * The guard is row-relative and requires seed provenance: a row's
   * `last_gsn` only means "everything at or below this is applied" when a
   * listing seed produced it. A log-derived row's `last_gsn` is the max of
   * this group's partial history, so an older Action from another group can
   * still carry content it lacks (#473/#475). The delivering group's bound is
   * not enough: a shared row can be seeded by a different group's listing.
   *
   * This guard sits on the delivery seam only. Log replay is exempt: it
   * rebuilds a row from whatever the log holds, in log order, and must not
   * second-guess it.
   */
  private async withoutAppliedUpdates(action: Action): Promise<Action> {
    if (action.gsn <= 0) return action;
    if (action.gsn > this.maxSeededThrough()) return action;

    const kept: Action["updates"][number][] = [];
    for (const update of action.updates) {
      // A merge or leaf replace compares by HLC, so an older one cannot
      // regress the row and can supply content another group's stream never
      // carried (#473). A `drop` or `delete` has no value to compare and can.
      if (update.method === "merge" || update.method === "replace") {
        kept.push(update);
        continue;
      }
      const row = this.replica.base(update.subject_id);
      if (row === undefined || action.gsn > row.last_gsn) {
        kept.push(update);
        continue;
      }
      // The row's position is only trustworthy as "already applied" when a
      // listing seed put it there: a log-derived row's `last_gsn` is the max
      // of this group's partial history, not the entity's global position.
      if (action.gsn <= (await this.seededThroughForEntity(update.subject_id))) continue;
      kept.push(update);
    }

    return kept.length === action.updates.length ? action : { ...action, updates: kept };
  }

  private maxSeededThrough(): number {
    let max = 0;
    for (const through of this.seededThrough.values()) max = Math.max(max, through);
    return max;
  }

  private noteSeededAction(action: Action): void {
    if (action.actor_id !== LISTING_SEED_ACTOR_ID) return;
    for (const update of action.updates) {
      const applied = this.seededEntityThrough.get(update.subject_id) ?? 0;
      this.seededEntityThrough.set(update.subject_id, Math.max(applied, action.gsn));
    }
  }

  /**
   * The highest position a listing seed applied to `entityId`.
   *
   * In-session seeds populate this directly. After a restart the seed Actions
   * are already in the log, so the first guarded delivery reads the row's own
   * Actions once rather than persisting an entity-indexed watermark.
   */
  private async seededThroughForEntity(entityId: string): Promise<number> {
    const cached = this.seededEntityThrough.get(entityId);
    if (cached !== undefined) return cached;

    let applied = 0;
    for (const candidate of await this.storage.actions.getForEntity(entityId)) {
      if (candidate.actor_id === LISTING_SEED_ACTOR_ID) {
        applied = Math.max(applied, candidate.gsn);
      }
    }
    this.seededEntityThrough.set(entityId, applied);
    return applied;
  }

  /**
   * Optimistically apply a locally-authored Action to the replica and
   * mirror the composed rows into the `storage.entities` shim, so local
   * reads and replica subscribers reflect the write before the server echo. The Action is not
   * appended to the action log: the log is the replay source the
   * materializer orders by GSN, and an unacknowledged Action has no
   * GSN to order by. The echo — appended with its server GSN — is what
   * eventually lands in the log, and re-deriving from it converges on
   * the same state.
   *
   * A patch or delete whose base row is not cached has nothing to
   * apply to; it is skipped and the echo (or a later catch-up)
   * supplies the base.
   */
  private async applyLocalAction(action: Action): Promise<void> {
    await this.hydrateReplica();
    this.replica.optimistic(action);
    await this.mirrorReplicaRows(action);
  }

  /**
   * The store read behind a residency miss. One `(row, component)` in, one
   * value out: the row envelope and only the named component are read, never
   * the rest of the row, and the read is read-only.
   */
  private async readStoredComponent(id: string, component: string): Promise<Entity | null> {
    const meta = await this.storage.entities.rowMeta(id);
    if (meta === null) return null;
    const value = await this.storage.entities.readComponent(id, component);
    return entityFromMeta(meta, value === undefined ? {} : { [componentField(component)]: value });
  }

  /** The carried set behind a cold read of a row the replica does not hold yet. */
  private async readStoredCarried(id: string): Promise<{
    readonly components: readonly string[];
    readonly versions: Readonly<Record<string, number>>;
  } | null> {
    const meta = await this.storage.entities.rowMeta(id);
    if (meta === null) return null;
    return { components: await this.storage.entities.componentsOf(id), versions: {} };
  }

  /**
   * Replace the durable rows in the `storage.entities` shim with the
   * replica's composed view.
   *
   * Mirroring replaces a stored row, so whether it can truncate the store is
   * a question about the store's row: mirror only when
   * `fullyResident(storeRow)`, meaning the replica covers every component
   * the durable row carries. Asking it of the replica's own row proves
   * nothing, because a row the replica holds carries a value for every
   * component it knows — including a placeholder a single component write
   * created before the replica had the row. The store row is then whole
   * while the replica's is not, so the update is applied to the store row
   * instead of replacing it.
   *
   * A subject the replica drops is normally left untouched — the shim
   * cannot represent absence, and the echo corrects it. A `delete` is the
   * exception: the shim *can* represent a tombstone, and leaving the row
   * live keeps local membership checks seeing a row the server no longer
   * has (a re-share then silently no-ops against a stale row, #623). A
   * revert deliberately keeps the old behaviour: the row the revert
   * converges on is the one the replica restored.
   */
  private async mirrorReplicaRows(
    action: Action,
    options: { readonly revert?: boolean } = {},
  ): Promise<void> {
    for (const update of action.updates) {
      const replicaRow = this.replica.get(update.subject_id);
      const base = await this.storage.entities.get(update.subject_id);
      // Mirroring over a store row that carries a component this view lacks
      // would drop that component durably.
      if (replicaRow !== undefined && (base === null || this.replica.fullyResident(base))) {
        await this.storage.entities.set(replicaRow);
        continue;
      }
      const row = applyUpdate(base ?? replicaRow ?? null, update, 0, action.hlc);
      if (row === null) continue;
      if (options.revert === true && replicaRow === undefined && update.method === "delete") {
        continue;
      }
      await this.storage.entities.set(row);
    }
  }

  /**
   * Drop a losing Action's optimistic writes, converging the replica on the
   * durable base, and mirror the reverted rows into the async
   * `storage.entities` shim. An entity the server never echoed has no base
   * row: the replica drops it, but the shim cannot represent absence and
   * keeps the stale optimistic row until a durable touch.
   */
  private async reMaterializeFromLog(action: Action): Promise<void> {
    this.replica.discard(action.id);
    await this.mirrorReplicaRows(action, { revert: true });
  }

  /**
   * Forward a batch of registry violations to every registered
   * listener, with the same error-isolation guarantees as
   * `TextDocument.onUpdate`. When no listener is
   * registered and the direction is `inbound`, falls back to
   * `console.warn` so apps that don't opt in keep the pre-hook
   * behavior.
   */
  private emitRegistryViolations(
    violations: readonly ValidationViolation[],
    context: RegistryViolationContext,
  ): void {
    emitRegistryViolations(this.registryViolationListeners, violations, context);
  }
}

const logReplicaSaveError = (thrown: unknown): void => {
  // eslint-disable-next-line no-console
  console.error("[SyncClient] replica save failed:", thrown);
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Build a fresh per-client `ModelRegistry` from a `Schema`. We
 * re-register every entity and relationship on a new registry rather
 * than sharing `schema._registry` so a client can mutate its own
 * registry at runtime without bleeding across clients that share
 * the same `schema` value. The `Relationship` platform model is
 * seeded so the public relationship-write path (`link` / `unlink` /
 * `setLinks`) can submit Relationship Updates.
 */
const buildRegistryFromSchema = (schema: AnySchema | undefined): ModelRegistry => {
  const registry = new ModelRegistry();
  if (schema === undefined) return registry;
  seedRegistry(registry, schema.models, schema.relationships);
  return registry;
};

/**
 * The SDK's own rows declare static component policy. A client without a
 * schema has no per-client registry, but an offline edge or membership write
 * must still converge silently, so resolve those declarations here.
 */
const systemPolicyRegistry = new ModelRegistry();
seedRegistry(systemPolicyRegistry, {}, undefined);

const conflictScopeFor = (
  registry: ModelRegistry,
  model: string,
  component: string,
): ConflictScope => {
  if (registry.has(model)) return registry.conflictScopeOf(model, component);
  if (systemPolicyRegistry.has(model))
    return systemPolicyRegistry.conflictScopeOf(model, component);
  return "field";
};

const isStructuralFor = (registry: ModelRegistry, model: string, component: string): boolean => {
  if (registry.has(model)) return registry.isStructural(model, component);
  return systemPolicyRegistry.isStructural(model, component);
};

const modelConflictScopeFor = (registry: ModelRegistry, model: string): ConflictScope => {
  if (registry.has(model)) return registry.modelConflictScope(model);
  return systemPolicyRegistry.modelConflictScope(model);
};

/**
 * Deterministic content hash of a composed schema. The 64-bit FNV-1a
 * digest of a JSON canonical form (object keys sorted at every
 * level) is enough for the server-side drift check; the hash is not
 * a security primitive.
 *
 * Entity and relationship records are walked by value. The builder's
 * `.default()` chain method is non-enumerable, so the canonical form sees
 * only a declared default annotation (which is part of the hash), not
 * the chain helper itself. An `undefined` annotation spells as `null`,
 * which is the spelling this hash was minted with: a schema that declares
 * one keeps the hash the server already accepted.
 */
const computeSchemaHash = (schema: AnySchema): string =>
  fnv1a64(canonicalKey(schema, { undefinedAs: "null" }));

const FNV_OFFSET_64 = 0xcbf29ce484222325n;
const FNV_PRIME_64 = 0x100000001b3n;

/** 64-bit FNV-1a, returned as a 16-char lowercase hex string. */
const fnv1a64 = (input: string): string => {
  let hash = FNV_OFFSET_64;
  for (let i = 0; i < input.length; i++) {
    hash ^= BigInt(input.charCodeAt(i));
    hash = BigInt.asUintN(64, hash * FNV_PRIME_64);
  }
  return hash.toString(16).padStart(16, "0");
};

/** The stored value of `component` on `row`, or `undefined`. */
const componentValueOf = (row: Entity | undefined, component: string): FieldValue | undefined => {
  if (row === undefined) return undefined;
  return row.data.fields[componentField(component)];
};

/**
 * Aggregate `validateAction` violations across a write batch. The
 * registry validates one action at a time; `write` calls this once per
 * batch to mirror the server's `rejected[]` mental model.
 */
const collectViolations = (
  actions: readonly Action[],
  registry: ModelRegistry,
): ValidationViolation[] => {
  const out: ValidationViolation[] = [];
  for (const action of actions) {
    out.push(...registry.validateAction(action));
  }
  return out;
};

/**
 * Fire `onRegistryViolation` for every registered listener. Throws
 * from a listener are isolated (logged, not propagated) so one bad
 * handler can't break the others — matches the existing
 * `onUpdate` error-isolation pattern on
 * `TextDocument`. When no listener is registered and the direction is
 * `inbound`, falls back to `console.warn` so apps that don't opt in
 * keep the pre-hook behavior.
 */
const emitRegistryViolations = (
  listeners: ReadonlySet<RegistryViolationListener>,
  violations: readonly ValidationViolation[],
  context: RegistryViolationContext,
): void => {
  if (listeners.size === 0) {
    if (context.direction === "inbound") {
      for (const v of violations) {
        // eslint-disable-next-line no-console
        console.warn("[ModelRegistry] incoming action violation:", v);
      }
    }
    return;
  }
  for (const cb of listeners) {
    try {
      cb(violations, context);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("[SyncClient] onRegistryViolation handler threw:", err);
    }
  }
};

interface ActiveSubscription {
  groupIds: string[];
  onEvent: (event: SSEEvent) => void;
  cancelled: boolean;
  stream: LiveStream | null;
  /**
   * Whether {@link SyncClient.runSubscriptionLoop} is running for this
   * subscription. A lifecycle park closes the stream from outside, and the
   * loop only returns to the top of its while on a drain outcome — so a park
   * that leaves no drain running waits on the wake, and a wake may only start
   * a loop when this is false.
   */
  looping: boolean;
  fromGsn: number;
}

/** A lifecycle listener's failure is the host's to see, not the client's to throw. */
const logLifecycleError = (err: unknown): void => {
  // eslint-disable-next-line no-console
  console.error("[SyncClient] lifecycle listener threw:", err);
};

/** A failed claim leaves the instance a reader; it must not break the loop. */
const logClaimError = (err: unknown): void => {
  // eslint-disable-next-line no-console
  console.error("[SyncClient] writer claim failed:", err);
};

const toGroupInfo = (raw: HandshakeResponse["groups"][number]): GroupInfo => ({
  id: raw.id,
  apps: raw.apps ?? null,
  permissions: raw.permissions,
  cursorValid: raw.cursor_valid,
  reason: raw.reason ?? null,
  cursor: raw.cursor,
});

/**
 * An unscoped group belongs to every app; a scoped one belongs to the
 * apps the server projects from its scope map. Without a local app label
 * nothing is filtered.
 */
const isInAppScope = (apps: readonly string[] | null, appId: string | undefined): boolean =>
  appId === undefined || apps === null || apps.includes(appId);

/**
 * Give every seeded group without an explicit scope the seeding client's
 * app, so a group the app created is in its view and nowhere else.
 */
const withDefaultAppScope = (data: SeedData, appId: string | undefined): SeedData => {
  if (appId === undefined) return data;
  return {
    ...data,
    groups: data.groups.map((group) =>
      group.apps === undefined ? { ...group, apps: [appId] } : group,
    ),
  };
};

const errorMessage = (err: unknown): string => {
  if (err instanceof Error) return err.message;
  return String(err);
};

/**
 * The wake-up for backfill (#475): an `ebb/membership` put is the delivery
 * that can name an entity the client cannot materialize.
 */
const isMembershipPut = (action: Action): boolean =>
  action.updates.some(
    (update) => isComponentUpdate(update) && update.component === EBB_COMPONENTS.membership,
  );

/** Returned by {@link SyncClient.handshake}. */
export interface HandshakeResult {
  actorId: string;
  groups: readonly GroupInfo[];
}

/** Options for {@link SyncClient.queryEntities}. */
export interface QueryOptions {
  /**
   * A disjunction of filter groups: groups are ORed, keys within a group
   * ANDed. A `null` value matches a field with no live value. `null`, `[]`,
   * or an omitted filter is unfiltered.
   */
  filter?: Filter | null;
  limit?: number;
  offset?: number;
}

/**
 * Params declared by a definition, or `never` when it can't be read.
 */
type ParamsOf<D> = D extends ActionDef<infer _S, infer P, infer _R> ? P : never;

/** Return value declared by a definition. */
type ResultOf<D> = D extends ActionDef<infer _S, infer _P, infer R> ? R : never;

/**
 * `client.actions` surface, keyed by the names in `actions`. Present
 * only when the client was built with a `Schema`; empty when no
 * actions were passed.
 */
export type ActionNamespaces<
  S,
  TActions extends Record<string, AnyActionDef> = Record<string, never>,
> =
  S extends Schema<Record<string, AnyModelDef>, unknown>
    ? {
        readonly actions: {
          [K in keyof TActions]: BoundAction<S, ParamsOf<TActions[K]>, ResultOf<TActions[K]>>;
        };
      }
    : // eslint-disable-next-line @typescript-eslint/ban-types
      {};

/**
 * Returned by {@link createClient}: the standard `SyncClient` surface
 * plus typed entity namespaces and `actions`. Entity namespaces are
 * read-only; `client.actions.<name>` is the one write path.
 */
export type NamespacedClient<
  S,
  TActions extends Record<string, AnyActionDef> = Record<string, never>,
  TFunctions extends Record<string, AnyFunctionContract> = Record<string, never>,
  R extends AnyPresenceRegistry | undefined = undefined,
> = SyncClient<R> &
  EntityNamespaces<S> &
  ActionNamespaces<S, TActions> &
  FunctionsNamespace<TFunctions>;

/**
 * Factory for {@link SyncClient}. Prefer this over `new SyncClient(...)`
 * so the import surface stays tidy.
 *
 * When `opts.schema` is a `Schema`, the returned client is a Proxy
 * that exposes `client.<entityName>.query()` — the typed thenable
 * chain — for every entity declared on the schema, plus
 * `client.actions`. The namespaces are read-only; every write is an
 * Action. The Proxy binds every method to the underlying
 * `SyncClient` so private-field access inside the SDK still resolves
 * correctly.
 */
export function createClient<
  S extends AnySchema | undefined = undefined,
  TActions extends Record<string, AnyActionDef> = Record<string, never>,
  TFunctions extends Record<string, AnyFunctionContract> = Record<string, never>,
  R extends AnyPresenceRegistry | undefined = undefined,
>(
  opts: SyncClientOptions<R> & { schema?: S; actions?: TActions; functions?: TFunctions },
): NamespacedClient<S, TActions, TFunctions, R> {
  if (opts.actions !== undefined && opts.schema === undefined) {
    throw new ActionDefinitionError([{ message: "createClient: `actions` requires a `schema`" }]);
  }
  const client = new SyncClient(opts);
  // Functions do not need a schema: an invocation is a network call, not a
  // local Action, so the map mounts on whatever client `createClient` built.
  if (opts.functions !== undefined) {
    const functions: Record<
      string,
      (input?: unknown, options?: FunctionCallOptions) => Promise<unknown>
    > = {};
    for (const [key, contract] of Object.entries(opts.functions)) {
      functions[key] = (input, options) =>
        client
          .invokeFunction(contract.name, input, options)
          .then(({ result, replayed }) => toFunctionReturn(result, replayed));
    }
    Object.defineProperty(client, "functions", {
      value: functions,
      enumerable: false,
      configurable: true,
    });
  }
  if (opts.schema === undefined) {
    return client as NamespacedClient<S, TActions, TFunctions, R>;
  }
  // The read path's capability: the registry its accessors resolve
  // against. Writes do not run through here.
  const readCap = {
    registry: client.registry,
    migrations: client.componentMigrations,
  };
  const namespaces = buildEntityNamespaces(opts.schema, readCap, {
    replica: client.replica,
    results: client.results,
    subscriptions: client.subscriptions,
    hydrated: () => client.isReplicaHydrated(),
    // Arrow over the public method keeps the namespace free of the
    // `client → namespace → client` import cycle.
    hydrate: () => client.hydrateReplica(),
  });
  // The action runtime's two halves: what it commits through, and the
  // local state its verbs resolve against after the callback returns.
  const actionCap: ActionCapability = {
    hydrate: () => client.hydrateReplica(),
    registry: client.registry,
    submitRelationshipUpdates: client.submitRelationshipUpdates.bind(client),
    freshHlc: () => client.freshHlc(),
    generateUpdateId: () => client.generateUpdateId(),
    actorId: client.actorId,
    appId: client.appId,
    read: {
      // `findPreSyncRow` reads the entity's earliest unresolved conflict's
      // `before` row (the conflicts view owns the detection-HLC ordering).
      preSyncRow: (entityId: string) => findPreSyncRow(client.conflicts, entityId),
      // The draft membership verbs resolve against the local cache after
      // the synchronous callback returns.
      memberships: (entityId: string) => readEntityMemberships(client.replica, entityId),
      // A `duplicate` copy source, and the grant the membership
      // guard reads. A wrong-type row reads as absent, like a missing one.
      entity: async (model: string, entityId: string) => {
        const row = await client.storage.entities.get(entityId);
        return row === null || row.model !== model ? null : row;
      },
      // A link write diffs its keys against the source row's live edges, which
      // are the replica's adjacency index. A row the replica cannot see reads
      // as unknown, so a verb that must diff refuses.
      relationshipTargets: async (as: string, type: string, sourceId: string) => {
        if (client.replica.get(sourceId) === undefined) return undefined;
        return client.replica.relationships({ as, type, sourceId });
      },
      // The `last_grant` guard reads the group's local member view.
      grants: async (groupId: string) => {
        // The guard reads grant rows only, so the ids come from the replica's
        // component index rather than a shared-model scan.
        const grantIds = client.replica.components(EBB_COMPONENTS.grant);
        const rows: Entity[] = [];
        for (const id of grantIds) {
          const row = client.replica.get(id);
          if (row !== undefined && row.deleted_hlc === null) rows.push(row);
        }
        return grantsOf(rows, groupId);
      },
    },
  };
  const actionRuntime = createActionRuntime(opts.schema, actionCap);
  // Each action mounts as a fresh wrapper so one definition can be
  // reused across clients; `.name` carries the map key.
  const actionNamespaces: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(opts.actions ?? {})) {
    if (raw.schema !== opts.schema) {
      throw new ActionDefinitionError([
        { actionName: key, message: "action was defined against a different schema" },
      ]);
    }
    // The descriptor's erased view; Params / Result are restored on
    // `client.actions` via the `TActions` generic.
    const run = (
      raw as unknown as { readonly [RUN]: (drafts: unknown, params: unknown) => unknown }
    )[RUN];
    const wrapper = (params: unknown): Promise<unknown> =>
      actionRuntime((drafts) => run(drafts, params));
    Object.defineProperty(wrapper, "name", { value: key, configurable: true });
    actionNamespaces[key] = wrapper;
  }
  Object.defineProperty(client, "actions", {
    value: actionNamespaces,
    enumerable: false,
    configurable: true,
  });
  return new Proxy(client, {
    get(target, prop, receiver) {
      if (typeof prop === "string") {
        const ns = (namespaces as Record<string, unknown>)[prop];
        if (ns !== undefined) return ns;
      }
      const value = Reflect.get(target, prop, receiver);
      if (typeof value === "function") {
        return value.bind(target);
      }
      return value;
    },
  }) as NamespacedClient<S, TActions, TFunctions, R>;
}
