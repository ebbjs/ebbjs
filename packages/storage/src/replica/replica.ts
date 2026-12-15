import {
  componentField,
  fieldComponent,
  isComponentUpdate,
  type Action,
  type Entity,
  type FieldValue,
  type Update,
} from "@ebbjs/core";

import { applyUpdate, RESIDENT_MAP_FIELDS, withAdoptedMapFields } from "../internal/materialize";
import { componentsOf, touchedComponentSet } from "../internal/component-index";
import {
  adoptReplicaRecord,
  isValidReplicaRecord,
  REPLICA_RECORD_FORMAT,
  toWireReplicaRecord,
} from "../internal/replica-record";
import type { MembershipLink } from "../types/entity-store";
import type { ReplicaRecord } from "../types/replica-store";

import { changeDeltaOf } from "./change-delta";
import { contentChanged } from "./content-changed";
import { MissingComponentError } from "./missing-component-error";
import { createResidency, type Release, type ResidencyKey } from "./residency";
import {
  carriedAfterWrite,
  createRowIndex,
  entryOf,
  isRemovable,
  sourceRow,
  type RowEntry,
} from "./row-index";
import { jsonBytes } from "./size";
import type {
  ChangeDelta,
  MembershipQuery,
  MembershipTransition,
  Replica,
  ReplicaBytes,
  ReplicaChange,
  ReplicaOptions,
  ReplicaStats,
  RelationshipQuery,
  Revision,
} from "./types";

export const DEFAULT_JOURNAL_CAPACITY = 1024;

/**
 * A journal that retains everything is `Infinity`, so the trimmer never finds
 * an excess. Non-positive and non-finite values are unbounded by contract.
 */
const journalCapacityOf = (capacity: number | undefined): number => {
  if (capacity === undefined) return DEFAULT_JOURNAL_CAPACITY;
  if (!Number.isFinite(capacity) || capacity <= 0) return Number.POSITIVE_INFINITY;
  return Math.max(1, Math.floor(capacity));
};

interface OptimisticWrite {
  readonly actionId: string;
  readonly update: Update;
  readonly hlc: string;
}

/**
 * An Update that arrived before any base row existed. The store reconciles by
 * replaying an entity's whole log in gsn order; an incremental core must keep
 * the Update explicitly so a later `put` can reconcile it (#475).
 */
interface OrphanUpdate {
  readonly update: Update;
  readonly gsn: number;
  readonly hlc: string;
  readonly position: number;
}

/** A composed view plus the components the row carries. */
interface Snapshot {
  readonly row: Entity | null;
  readonly components: readonly string[];
}

/** One cold component read, shared by every caller that asked for it. */
interface PendingRead {
  /** Set when the row left the replica, so a late result installs nothing. */
  cancelled: boolean;
  /** The read's own outcome, awaited by every coalesced caller. */
  promise: Promise<void>;
}

/**
 * A durable base the overlay is composed over. It exists only while a row has
 * optimistic writes; every other row's base is its index entry plus the value
 * cache. `components` is the base's carried set, which its row cannot state: a
 * value out of memory is carried but absent (ADR 0007 decision 7).
 */
interface BaseState extends CarriedSet {
  readonly row: Entity | null;
}

/** A row's carried set and the stamp each member was materialized at. */
type CarriedSet = Pick<RowEntry, "components" | "versions">;

/** A row that carries nothing: a fresh placeholder, or a base that emptied. */
const NO_CARRIED: CarriedSet = { components: [], versions: {} };

/** A write that stamps nothing. */
const NO_WRITTEN: ReadonlySet<string> = new Set();

const sameFields = (
  a: Readonly<Record<string, FieldValue>>,
  b: Readonly<Record<string, FieldValue>>,
): boolean => {
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((key) => a[key] === b[key]);
};

const rowMetaEquals = (a: Entity, b: Entity): boolean =>
  a.id === b.id &&
  a.model === b.model &&
  a.exists === b.exists &&
  a.created_hlc === b.created_hlc &&
  a.updated_hlc === b.updated_hlc &&
  a.deleted_hlc === b.deleted_hlc &&
  a.last_gsn === b.last_gsn;

const entityOfEntry = (entry: RowEntry, data: Entity["data"]): Entity => ({
  id: entry.id,
  model: entry.model,
  data,
  exists: entry.exists,
  created_hlc: entry.createdHlc,
  updated_hlc: entry.updatedHlc,
  deleted_hlc: entry.deletedHlc,
  last_gsn: entry.lastGsn,
});

const rowFromEntry = (entry: RowEntry, extra?: Readonly<Record<string, FieldValue>>): Entity =>
  entityOfEntry(entry, {
    fields: extra === undefined ? entry.fields : { ...entry.fields, ...extra },
  });

/** The values a row carries that live outside its entry: map-shaped user components. */
const extraFieldsOf = (row: Entity, entry: RowEntry): Readonly<Record<string, FieldValue>> => {
  const extra: Record<string, FieldValue> = {};
  for (const [field, value] of Object.entries(row.data.fields)) {
    if (entry.fields[field] === undefined) extra[field] = value;
  }
  return extra;
};

interface Envelope {
  readonly id: string;
  readonly model: string;
  readonly exists: boolean;
  readonly created_hlc: string | null;
  readonly updated_hlc: string;
  readonly deleted_hlc: string | null;
  readonly last_gsn: number;
}

const envelopeShape = (row: Envelope): Envelope => ({
  id: row.id,
  model: row.model,
  exists: row.exists,
  created_hlc: row.created_hlc,
  updated_hlc: row.updated_hlc,
  deleted_hlc: row.deleted_hlc,
  last_gsn: row.last_gsn,
});

/** A row's envelope: everything but its component values. */
const envelopeBytes = (entry: RowEntry): number =>
  jsonBytes(
    envelopeShape({
      id: entry.id,
      model: entry.model,
      exists: entry.exists,
      created_hlc: entry.createdHlc,
      updated_hlc: entry.updatedHlc,
      deleted_hlc: entry.deletedHlc,
      last_gsn: entry.lastGsn,
    }),
  );

/** An empty structure retains nothing, so it must not cost its JSON punctuation. */
const recordBytes = (shape: Readonly<Record<string, unknown>>): number =>
  Object.keys(shape).length === 0 ? 0 : jsonBytes(shape);

/**
 * `index` owns every lookup a query reads; `values` owns the component values
 * that may leave memory. For an overlaid row the durable base is kept in
 * `overlaidBase`, so discarding the writes can restore it.
 */
export const createReplica = (options?: ReplicaOptions): Replica => {
  const declaredVersion = (component: string): number =>
    options?.versions?.declared(component) ?? 1;

  const index = createRowIndex();
  /** Values that do not live in an entry: the map-shaped user components. */
  const values = new Map<string, Readonly<Record<string, FieldValue>>>();
  // Cached row objects: iterate answers with entry fields, get with the
  // composition. `bytes` counts their data, not the caches.
  const entryRows = new Map<string, Entity>();
  const composedRows = new Map<string, Entity>();
  const overlay = new Map<string, OptimisticWrite[]>();
  /** The durable base under an overlaid row, kept only while writes are pending. */
  const overlaidBase = new Map<string, BaseState>();
  const orphans = new Map<string, OrphanUpdate[]>();
  const journalCapacity = journalCapacityOf(options?.journalCapacity);
  /**
   * One residency module over the host's timer and clock seam: holds keep a
   * value resident, removable values wait out grace, and overlay holds keep a
   * row's values while unconfirmed writes exist.
   */
  const residency = createResidency({
    residencyTtlMs: options?.residencyTtlMs,
    timers: options?.timers,
    now: options?.now,
    onDrop: (key) => dropResidentValue(key),
  });
  /**
   * Cold reads in flight, per row then component, shared by concurrent readers.
   * An entry lives exactly as long as its read: `settleRead` is the only way
   * one goes away, and a row's map goes with its last entry.
   */
  const inFlightReads = new Map<string, Map<string, PendingRead>>();
  /** Updates that landed for a row while a cold read was in flight. */
  const pendingWrites = new Map<string, OrphanUpdate[]>();
  let journal: ReplicaChange[] = [];
  // Head cursor into `journal`: trimming advances it in O(1), and a later
  // splice drops the dead prefix once it dominates the array.
  let journalStart = 0;

  let revision: Revision = 0;
  let changeFloor: Revision = 0;
  let lastPosition = 0;
  const listeners = new Set<() => void>();

  /** Notify derived readers after the composed view has settled. */
  const notify = (): void => {
    for (const listener of listeners) {
      try {
        listener();
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error("[Replica] change listener threw:", err);
      }
    }
  };

  const hasReadInFlight = (id: string): boolean => {
    const reads = inFlightReads.get(id);
    return reads !== undefined && reads.size > 0;
  };

  /** Cancel a row's cold reads: whatever they return must not land. */
  const cancelReadsFor = (id: string): void => {
    const reads = inFlightReads.get(id);
    if (reads !== undefined) {
      for (const pending of reads.values()) pending.cancelled = true;
      inFlightReads.delete(id);
    }
    pendingWrites.delete(id);
  };

  /**
   * Drop one read's bookkeeping, whatever it returned. Identity-guarded, so a
   * read that settles after its row was dropped cannot delete its successor.
   */
  const settleRead = (id: string, component: string, pending: PendingRead): void => {
    const reads = inFlightReads.get(id);
    if (reads === undefined || reads.get(component) !== pending) return;
    reads.delete(component);
    if (reads.size === 0) inFlightReads.delete(id);
  };

  /** Drop every read in flight, so no result lands in a replaced view. */
  const cancelAllReads = (): void => {
    for (const id of inFlightReads.keys()) cancelReadsFor(id);
  };

  /** Append one content change: the values of a row that stayed in its set. */
  const journalContent = (
    id: string,
    deleted: boolean,
    components: readonly string[],
    delta: ChangeDelta,
  ): void => {
    revision += 1;
    const change: ReplicaChange = { revision, id, kind: "content", deleted, components, delta };
    journal.push(change);
    trimJournal();
  };

  /**
   * Append one membership change: the row's place in a model's set moved. It
   * names no component, because a row can enter or leave carrying anything.
   */
  const journalMembership = (
    id: string,
    deleted: boolean,
    membership: MembershipTransition,
    models: readonly string[],
    delta: ChangeDelta,
  ): void => {
    revision += 1;
    const change: ReplicaChange = {
      revision,
      id,
      kind: "membership",
      deleted,
      membership,
      models,
      delta,
    };
    journal.push(change);
    trimJournal();
  };

  const retainedChanges = (): number => journal.length - journalStart;

  /**
   * Drop the oldest changes once the retained window exceeds the configured
   * capacity. The floor moves to the newest dropped revision: from there the
   * retained journal is complete again, and an older cursor cannot be served.
   */
  const trimJournal = (): void => {
    const excess = retainedChanges() - journalCapacity;
    if (excess <= 0) return;
    journalStart += excess;
    changeFloor = journal[journalStart - 1].revision;
    if (journalStart * 2 >= journal.length) {
      journal = journal.slice(journalStart);
      journalStart = 0;
    }
  };

  /** The entry fields plus whatever values the cache holds. */
  const viewOf = (id: string): Entity | null => {
    const entry = index.get(id);
    if (entry === undefined) return null;
    const extra = values.get(id);
    if (extra === undefined || Object.keys(extra).length === 0) {
      return entryRows.get(id) ?? null;
    }
    const fields = { ...entry.fields, ...extra };
    const cached = composedRows.get(id);
    const data =
      cached !== undefined && sameFields(cached.data.fields, fields) ? cached.data : { fields };
    const row = entityOfEntry(entry, data);
    if (cached !== undefined && rowMetaEquals(cached, row)) return cached;
    composedRows.set(id, row);
    return row;
  };

  /**
   * The resident components of a row and whether each may leave memory, read
   * from its index entry and value cache. This is the diff source every
   * residency report is measured against.
   */
  const residencyViewOf = (id: string): Map<string, boolean> => {
    const view = new Map<string, boolean>();
    const entry = index.get(id);
    if (entry === undefined) return view;
    for (const [field, value] of Object.entries(entry.fields)) {
      const component = fieldComponent(entry.model, field);
      view.set(component, isRemovable(component, value));
    }
    const extra = values.get(id);
    if (extra !== undefined) {
      for (const [field, value] of Object.entries(extra)) {
        const component = fieldComponent(entry.model, field);
        view.set(component, isRemovable(component, value));
      }
    }
    return view;
  };

  /** Tell the residency module which resident components arrived or left. */
  const syncResidency = (
    id: string,
    previous: ReadonlyMap<string, boolean>,
    next: ReadonlyMap<string, boolean>,
  ): void => {
    for (const [component, removable] of next) {
      if (!previous.has(component) || previous.get(component) !== removable) {
        residency.becameResident({ entityId: id, component }, removable);
      }
    }
    for (const component of previous.keys()) {
      if (!next.has(component)) residency.remove({ entityId: id, component });
    }
  };

  const syncRowResidency = (id: string, previous: ReadonlyMap<string, boolean>): void => {
    syncResidency(id, previous, residencyViewOf(id));
  };

  /**
   * Write the index entry for a settled row, and replace its cached views.
   * `carried` is the set the row carried before the write, which its own fields
   * cannot state once a removable value is out of memory; `written` and
   * `dropped` are how the write edited that set.
   */
  const setIndexedRow = (
    id: string,
    row: Entity | null,
    carried: CarriedSet,
    written: ReadonlySet<string> = NO_WRITTEN,
    dropped: readonly string[] = [],
  ): void => {
    const previousResidency = residencyViewOf(id);
    if (row === null) {
      index.remove(id);
      entryRows.delete(id);
      composedRows.delete(id);
      values.delete(id);
      syncRowResidency(id, previousResidency);
      return;
    }
    const entry = index.set({ ...entryOf(row), ...carriedAfter(carried, row, written, dropped) });
    const previous = entryRows.get(id);
    const data =
      previous !== undefined && sameFields(previous.data.fields, entry.fields)
        ? previous.data
        : { fields: entry.fields };
    entryRows.set(id, entityOfEntry(entry, data));
    const extra = extraFieldsOf(row, entry);
    if (Object.keys(extra).length === 0) values.delete(id);
    else values.set(id, extra);
    syncRowResidency(id, previousResidency);
  };

  /**
   * Install one row list entry as it stands. A loaded entry is not recomputed
   * from a row: it already states its carried components, so a removable value
   * that is not resident stays carried with no value beside it (ADR 0007
   * decision 7).
   */
  const installEntry = (entry: RowEntry): void => {
    const pooled = index.set(entry);
    entryRows.set(pooled.id, entityOfEntry(pooled, { fields: pooled.fields }));
    composedRows.delete(pooled.id);
  };

  /**
   * A loaded entry keeps the stamps it persisted. A component the entry names
   * without a stamp falls back to its declared version, exactly as a write
   * that had never been stamped would.
   */
  const withDeclaredVersions = (entry: RowEntry): RowEntry => {
    const unstamped = entry.components.filter(
      (component) => entry.versions[component] === undefined,
    );
    if (unstamped.length === 0) return entry;
    const versions: Record<string, number> = { ...entry.versions };
    for (const component of unstamped) versions[component] = declaredVersion(component);
    return { ...entry, versions };
  };

  /** Remove a row's base, overlay, and index traces without journaling. */
  const removeRow = (id: string): void => {
    const previousResidency = residencyViewOf(id);
    const carried = index.get(id)?.components ?? [];
    index.remove(id);
    entryRows.delete(id);
    composedRows.delete(id);
    values.delete(id);
    overlay.delete(id);
    overlaidBase.delete(id);
    orphans.delete(id);
    cancelReadsFor(id);
    syncResidency(id, previousResidency, new Map());
    for (const component of carried) {
      if (!previousResidency.has(component)) {
        residency.remove({ entityId: id, component });
      }
    }
    residency.releaseOverlayHold(id);
  };

  /** The durable base under a row: the overlaid snapshot, or the index entry. */
  const baseStateOf = (id: string): BaseState | null => {
    const base = overlaidBase.get(id);
    if (base !== undefined) return base;
    const entry = index.get(id);
    if (entry === undefined) return null;
    return {
      row: rowFromEntry(entry, values.get(id)),
      components: entry.components,
      versions: entry.versions,
    };
  };

  /**
   * The carried set and stamps a write leaves. The set comes from `carried`
   * rather than from `row`, because a row states only the components whose
   * value it holds (ADR 0007 decision 7). A written component is stamped at its
   * declaration; every other member keeps the stamp it was materialized at,
   * which is looked up by field since a model change renames a component.
   */
  const carriedAfter = (
    carried: CarriedSet,
    row: Entity,
    written: ReadonlySet<string>,
    dropped: readonly string[],
  ): CarriedSet => {
    const components = carriedAfterWrite(carried.components, row, dropped);
    const stamps = new Map<string, number>();
    for (const [component, version] of Object.entries(carried.versions)) {
      stamps.set(componentField(component), version);
    }
    const versions: Record<string, number> = {};
    for (const component of components) {
      versions[component] = written.has(component)
        ? declaredVersion(component)
        : (stamps.get(componentField(component)) ?? declaredVersion(component));
    }
    return { components, versions };
  };

  /**
   * A base after a write: its carried set follows the row, and empties with it.
   */
  const baseAfter = (
    carried: CarriedSet,
    row: Entity | null,
    written: ReadonlySet<string>,
    dropped: readonly string[],
  ): BaseState =>
    row === null
      ? { row: null, ...NO_CARRIED }
      : { row, ...carriedAfter(carried, row, written, dropped) };

  /**
   * The component whose value a write defers because the row carries it with
   * no value in memory. Merging over that absence would answer only the
   * update's keys, so applying it advances the row facts and leaves the value
   * to the next materializing read. The carried set is matched by field, not
   * by component name: a create that renames the row renames its carried
   * members while an update can still name the model it was written under.
   */
  const deferredComponent = (
    update: Update,
    carried: readonly string[],
    row: Entity | null,
    next: Entity,
  ): string | null => {
    if (row === null || !isComponentUpdate(update) || update.method === "drop") return null;
    const field = componentField(update.component);
    if (!carried.some((component) => componentField(component) === field)) return null;
    return row.data.fields[field] === undefined ? fieldComponent(next.model, field) : null;
  };

  /** Apply one Update to `row`, deferring a carried component with no value. */
  const applyRowUpdate = (
    row: Entity | null,
    update: Update,
    gsn: number,
    hlc: string,
    carried: readonly string[],
  ): { readonly row: Entity | null; readonly deferred: string | null } => {
    const next = applyUpdate(row, update, gsn, hlc, RESIDENT_MAP_FIELDS);
    const deferred =
      next === null || row === null ? null : deferredComponent(update, carried, row, next);
    if (next === null || row === null || deferred === null) return { row: next, deferred: null };
    return { row: { ...next, data: row.data }, deferred };
  };

  const withDeferred = (hints: readonly string[], component: string | null): readonly string[] =>
    component === null || hints.includes(component) ? hints : [...hints, component];

  /** The components an update sequence stamps at their declaration. */
  const writtenComponents = (updates: readonly Update[]): ReadonlySet<string> => {
    const written = new Set<string>();
    for (const update of updates) {
      if (isComponentUpdate(update) && update.method !== "drop") written.add(update.component);
    }
    return written;
  };

  /**
   * The components a write sequence drops: a `drop` no later write in the same
   * sequence restores. Only a drop takes a member out of the carried set, so
   * this is what a write may remove.
   */
  const droppedComponents = (updates: readonly Update[]): readonly string[] => {
    const dropped = new Set<string>();
    for (const update of updates) {
      if (!isComponentUpdate(update)) continue;
      if (update.method === "drop") dropped.add(update.component);
      else dropped.delete(update.component);
    }
    return [...dropped];
  };

  /** Merge the value cache into a base row that holds only durable values. */
  const withResidentValues = (id: string, row: Entity | null): Entity | null => {
    const extra = values.get(id);
    if (row === null || extra === undefined) return row;
    return { ...row, data: { fields: { ...extra, ...row.data.fields } } };
  };

  /** Compose the overlay's writes over a base row, reporting deferred values. */
  const composeRow = (
    id: string,
    base: Entity | null,
  ): { readonly row: Entity | null; readonly deferred: readonly string[] } => {
    let carried = overlaidBase.get(id)?.components ?? [];
    let row = withResidentValues(id, base);
    let deferred: readonly string[] = [];
    for (const write of overlay.get(id) ?? []) {
      const applied = applyRowUpdate(row, write.update, 0, write.hlc, carried);
      row = applied.row;
      deferred = withDeferred(deferred, applied.deferred);
      carried =
        row === null ? [] : carriedAfterWrite(carried, row, droppedComponents([write.update]));
    }
    return { row, deferred };
  };

  /** Settle the index on the composed view; the one write path for lookups. */
  const deriveIndex = (id: string): readonly string[] => {
    const overlaid = overlaidBase.get(id);
    if (overlaid === undefined) return [];
    const writes = overlay.get(id) ?? [];
    const updates = writes.map((write) => write.update);
    const { row, deferred } = composeRow(id, overlaid.row);
    const closing = writes.length === 0;
    if (closing) overlaidBase.delete(id);
    if (row === null) removeRow(id);
    else setIndexedRow(id, row, overlaid, writtenComponents(updates), droppedComponents(updates));
    // Closing the overlay re-evaluates the ordinary rule: an unheld removable
    // value enters grace, a non-removable one leaves tracking.
    if (closing) residency.releaseOverlayHold(id);
    return deferred;
  };

  const capture = (id: string): Snapshot => ({
    row: viewOf(id),
    components: index.get(id)?.components ?? [],
  });

  const get = (id: string): Entity | undefined => viewOf(id) ?? undefined;

  const iterate = (model: string): readonly Entity[] =>
    index.idsOfModel(model).flatMap((id) => {
      const row = entryRows.get(id);
      return row === undefined ? [] : [row];
    });

  /** Append an update waiting for a base row, keyed by its subject. */
  const bufferUpdate = (buffer: Map<string, OrphanUpdate[]>, entry: OrphanUpdate): void => {
    const id = entry.update.subject_id;
    const pending = buffer.get(id);
    if (pending === undefined) buffer.set(id, [entry]);
    else pending.push(entry);
  };

  /**
   * Apply one Update to the base. A row with optimistic writes applies into the
   * base snapshot the writes are composed over; every other row applies into
   * its index entry and value cache. Returns the component whose value was
   * deferred, so the journal can name it as touched.
   */
  const applyToBase = (
    update: Update,
    gsn: number,
    hlc: string,
    position: number,
  ): string | null => {
    const id = update.subject_id;

    // The local store row is read asynchronously; keep updates that land while
    // that read is in flight so the install replays them instead of hiding
    // them behind a snapshot taken before they arrived.
    if (hasReadInFlight(id)) {
      bufferUpdate(pendingWrites, { update, gsn, hlc, position });
      return null;
    }

    const overlaid = overlaidBase.get(id);
    if (overlaid !== undefined) {
      const applied = applyRowUpdate(overlaid.row, update, gsn, hlc, overlaid.components);
      overlaidBase.set(
        id,
        baseAfter(overlaid, applied.row, writtenComponents([update]), droppedComponents([update])),
      );
      return applied.deferred;
    }

    const entry = index.get(id);
    const previous = entry === undefined ? null : rowFromEntry(entry, values.get(id));
    const applied = applyRowUpdate(previous, update, gsn, hlc, entry?.components ?? []);
    const next = applied.row;

    if (next === null) {
      if (previous === null) {
        // A drop for a row this replica has never held: keep the Update so a
        // later base can replay it in gsn order.
        if (update.method === "drop") bufferUpdate(orphans, { update, gsn, hlc, position });
        return null;
      }
      removeRow(id);
      return null;
    }

    setIndexedRow(
      id,
      next,
      entry ?? NO_CARRIED,
      writtenComponents([update]),
      droppedComponents([update]),
    );
    return applied.deferred;
  };

  /**
   * Apply the writes that arrived before this row had a base into it, now that
   * one does. Only Updates newer than the Action that opened the row survive;
   * older ones are subsumed by it, exactly as the store's gsn-ordered replay
   * would apply them.
   */
  const replayOrphans = (id: string, baseGsn: number): readonly string[] => {
    const pending = orphans.get(id);
    if (pending === undefined) return [];
    const base = baseStateOf(id)?.row ?? null;
    if (base === null) return [];
    orphans.delete(id);

    const survivors = pending
      .filter((orphan) => orphan.gsn > baseGsn)
      .sort((a, b) => a.gsn - b.gsn);
    let hints: readonly string[] = [];
    for (const orphan of survivors) {
      hints = withDeferred(
        hints,
        applyToBase(orphan.update, orphan.gsn, orphan.hlc, orphan.position),
      );
    }
    return hints;
  };

  /**
   * Recompute the composed view after the base or overlay changed, journaling
   * iff a reader can see the difference. `previous` is the composed view
   * captured before the change, which is what makes an echo of an
   * already-visible optimistic write a no-op for the revision.
   */
  const resync = (id: string, previous: Snapshot, deferredHints: readonly string[] = []): void => {
    const composedHints = deriveIndex(id);
    const view = viewOf(id);
    const components = index.get(id)?.components ?? [];
    // The old side of every index key is only in hand here, so the delta is
    // recorded now and rides whichever change this write journals — a row that
    // left removes edges and a group the post-change row cannot name.
    const delta = changeDeltaOf(id, previous, { row: view, components });
    const before = sourceRow(previous.row);
    const after = sourceRow(view);

    if (after !== null) {
      if (before === null) {
        journalMembership(id, false, "entered", [after.model], delta);
        return;
      }
      if (before.model !== after.model) {
        journalMembership(id, false, "changed-model", [before.model, after.model], delta);
        return;
      }
    } else if (before !== null) {
      journalMembership(id, view?.deleted_hlc != null, "left", [before.model], delta);
      return;
    }

    // A row out of the set on both sides and absent now is unobservable: there
    // is nothing left to name.
    if (view === null) return;
    const touched = touchedComponentSet(previous.row, previous.components, view, components);
    const changed = contentChanged(previous.row, view);
    const hints = changed ? [...composedHints, ...deferredHints] : [];
    const allTouched = hints.length === 0 ? touched : [...new Set([...touched, ...hints])];
    if (changed || allTouched.length > 0) {
      journalContent(id, view.deleted_hlc !== null, allTouched, delta);
    }
  };

  const rememberView = (before: Map<string, Snapshot>, id: string): void => {
    if (!before.has(id)) before.set(id, capture(id));
  };

  /** Drop one action's overlay writes, capturing the pre-change views. */
  const dropOverlay = (actionId: string, before: Map<string, Snapshot>): string[] => {
    const affected: string[] = [];
    for (const [id, writes] of overlay) {
      if (!writes.some((write) => write.actionId === actionId)) continue;
      rememberView(before, id);
      affected.push(id);
    }
    for (const id of affected) {
      const writes = overlay.get(id) ?? [];
      const remaining = writes.filter((write) => write.actionId !== actionId);
      if (remaining.length === 0) overlay.delete(id);
      else overlay.set(id, remaining);
    }
    return affected;
  };

  /**
   * Apply the writes that waited behind a cold read, and settle them like any
   * other write. Returns whether anything was replayed, so the caller can
   * notify once for the batch.
   */
  const replayBufferedWrites = (id: string, pending?: Snapshot): boolean => {
    const buffered = pendingWrites.get(id);
    if (buffered === undefined) return false;
    pendingWrites.delete(id);
    const previous = pending ?? capture(id);
    let hints: readonly string[] = [];
    for (const entry of buffered) {
      hints = withDeferred(hints, applyToBase(entry.update, entry.gsn, entry.hlc, entry.position));
    }
    resync(id, previous, hints);
    return true;
  };

  const ingest = (action: Action, delta: readonly Update[], position: number): Revision => {
    const before = new Map<string, Snapshot>();
    for (const update of delta) rememberView(before, update.subject_id);

    // The echo of an optimistic Action now lives in the base; drop its overlay.
    const echoed = dropOverlay(action.id, before);

    // A create opens the row and the row's components land in the same Action,
    // so a buffered later write is applied once the whole Action is in — not on
    // the first Update that makes the row exist, which would order it before
    // the components delivered with the create.
    const awaitingOrphans = [...orphans.keys()].filter((id) => index.get(id) === undefined);

    const hints = new Map<string, readonly string[]>();
    const noteDeferred = (id: string, deferred: string | null): void => {
      hints.set(id, withDeferred(hints.get(id) ?? [], deferred));
    };
    for (const update of delta) {
      noteDeferred(update.subject_id, applyToBase(update, action.gsn, action.hlc, position));
    }
    for (const id of awaitingOrphans) {
      for (const component of replayOrphans(id, action.gsn)) noteDeferred(id, component);
    }
    if (position > lastPosition) lastPosition = position;

    const touched = new Set<string>(delta.map((update) => update.subject_id));
    for (const id of echoed) touched.add(id);
    for (const id of touched) {
      resync(id, before.get(id) ?? capture(id), hints.get(id) ?? []);
    }
    notify();
    return revision;
  };

  const optimistic = (action: Action): Revision => {
    const before = new Map<string, Snapshot>();
    const touched = new Set<string>();
    for (const update of action.updates) {
      const id = update.subject_id;
      rememberView(before, id);
      touched.add(id);
      if (!overlaidBase.has(id)) {
        overlaidBase.set(id, baseStateOf(id) ?? { row: null, ...NO_CARRIED });
        residency.takeOverlayHold(id);
      }
      const write: OptimisticWrite = { actionId: action.id, update, hlc: action.hlc };
      const writes = overlay.get(id);
      if (writes === undefined) overlay.set(id, [write]);
      else writes.push(write);
    }
    for (const id of touched) resync(id, before.get(id) ?? capture(id));
    notify();
    return revision;
  };

  const discard = (actionId: string): Revision => {
    const before = new Map<string, Snapshot>();
    const affected = dropOverlay(actionId, before);
    for (const id of affected) resync(id, before.get(id) ?? capture(id));
    notify();
    return revision;
  };

  /**
   * Eviction is a visible removal, so each dropped row journals one change
   * naming what it took with it: the model it was filed under, and the edges and
   * group no longer readable from the row.
   */
  const evict = (ids: readonly string[]): Revision => {
    const seen = new Set<string>();
    let removed = false;
    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      const previous = capture(id);
      removeRow(id);
      if (previous.row === null) continue;
      removed = true;
      const delta = changeDeltaOf(id, previous, { row: null, components: [] });
      const filed = sourceRow(previous.row);
      // A row no model has filed belongs to no set, so what a reader loses is
      // the values it carried rather than a place in a model.
      if (filed === null)
        journalContent(id, previous.row.deleted_hlc !== null, previous.components, delta);
      else journalMembership(id, previous.row.deleted_hlc !== null, "left", [filed.model], delta);
    }
    if (removed) notify();
    return revision;
  };

  const load = (record: ReplicaRecord): Revision => {
    if (!isValidReplicaRecord(record)) return revision;
    index.clear();
    values.clear();
    entryRows.clear();
    composedRows.clear();
    orphans.clear();
    overlay.clear();
    overlaidBase.clear();
    cancelAllReads();
    // A load replaces the in-memory view, so every hold, overlay hold and
    // pending grace on the old values goes with it. Reset cancels timers and bumps
    // generations, so a stale callback can never drop a value in the new view.
    residency.reset();
    journal.length = 0;
    journalStart = 0;
    // A record crosses into the replica as plain data, so its large map fields
    // are adopted back into the resident containers the merge path expects.
    // The stores adopt at their own boundary; adopting twice is idempotent
    // (`adoptMapFields` returns an unchanged field), and doing it here too
    // keeps `load` safe for a record that arrives with no store in between:
    // the feed baseline of #986, or a `JSON.parse`d saved record.
    for (const entry of adoptReplicaRecord(record).entries) {
      installEntry(withDeclaredVersions(entry));
    }
    // A load replaces the journal wholesale. When it advances the revision,
    // that jump is the signal; when it does not (a restore of the same
    // durable base), bump by one so derived readers still observe the swap.
    revision = record.revision > revision ? record.revision : revision + 1;
    changeFloor = revision;
    lastPosition = record.position;
    notify();
    return revision;
  };

  const toRecord = (): ReplicaRecord => {
    let oldest = Number.POSITIVE_INFINITY;
    for (const pending of orphans.values()) {
      for (const orphan of pending) oldest = Math.min(oldest, orphan.position);
    }
    // A record omits an orphan (there is no base row), so the watermark must
    // not advance past it or hydrate would replay the tail only after the base.
    const position =
      oldest === Number.POSITIVE_INFINITY ? lastPosition : Math.min(lastPosition, oldest - 1);
    const entries: RowEntry[] = [];
    for (const entry of index.entries()) {
      const base = overlaidBase.get(entry.id);
      if (base === undefined) {
        entries.push(entry);
        continue;
      }
      // A row with pending optimistic writes is persisted from its durable
      // base and that base's versions, never from the composed view: an
      // unconfirmed write must not come back as confirmed after a reload. Its
      // carried set comes from the base too, since a base row cannot state a
      // component whose value is out of memory.
      if (base.row === null) continue;
      entries.push({
        ...entryOf(base.row, base.versions),
        components: base.components,
        versions: base.versions,
      });
    }
    // The row list is the whole record. A value the entry does not hold — a
    // body, or any other component ADR 0007 makes removable — is not persisted:
    // the row store has it, and the log replays what it does not (#977).
    // Flattening at the record boundary is what keeps the payload plain data
    // when an entry holds an `ebb/*` map container past the flip point.
    return toWireReplicaRecord({ format: REPLICA_RECORD_FORMAT, position, revision, entries });
  };

  const stats = (): ReplicaStats => {
    const byModel: Record<string, number> = {};
    let total = 0;
    let components = 0;
    for (const entry of index.entries()) {
      total += 1;
      byModel[entry.model] = (byModel[entry.model] ?? 0) + 1;
      components += entry.components.length;
    }
    return {
      entities: total,
      byModel,
      residency: residency.stats(),
      components,
      revision,
      position: lastPosition,
      changes: retainedChanges(),
      changeFloor,
      readsInFlight: inFlightReads.size,
    };
  };

  /**
   * The overlay's own writes, the composed views it caches, and the updates
   * waiting for a base row. All three exist only because a write is unconfirmed.
   */
  const unconfirmedWriteBytes = (): number => {
    const overlayShape: Record<string, readonly OptimisticWrite[]> = {};
    for (const [id, writes] of overlay) overlayShape[id] = writes;
    const orphanShape: Record<string, readonly OrphanUpdate[]> = {};
    for (const [id, updates] of orphans) orphanShape[id] = updates;
    let views = 0;
    for (const id of overlay.keys()) {
      const row = viewOf(id);
      if (row === null) continue;
      views += jsonBytes(envelopeShape(row));
      views += jsonBytes(row.data);
    }
    return recordBytes(overlayShape) + recordBytes(orphanShape) + views;
  };

  const bytes = (): ReplicaBytes => {
    let rows = 0;
    let valueBytes = 0;
    for (const entry of index.entries()) {
      const base = overlaidBase.get(entry.id);
      const row = base === undefined ? viewOf(entry.id) : base.row;
      if (row === null) continue;
      const baseEntry = base === undefined ? entry : entryOf(row, base.versions);
      rows += envelopeBytes(baseEntry);
      valueBytes += jsonBytes(baseEntry.fields);
      if (base === undefined) {
        const extra = values.get(entry.id);
        if (extra !== undefined) valueBytes += jsonBytes(extra);
      }
    }
    const indexBytes = index.bytes();
    const journalBytes = journal.length === 0 ? 0 : jsonBytes(journal);
    const unconfirmedWrites = unconfirmedWriteBytes();
    return {
      rows,
      values: valueBytes,
      index: indexBytes,
      journal: journalBytes,
      unconfirmedWrites,
      total: rows + valueBytes + indexBytes + journalBytes + unconfirmedWrites,
    };
  };

  const changesSince = (from: Revision): readonly ReplicaChange[] => {
    if (from < changeFloor) return [];
    const changes: ReplicaChange[] = [];
    for (let index = journalStart; index < journal.length; index += 1) {
      const change = journal[index];
      if (change.revision > from) changes.push(change);
    }
    return changes;
  };

  /**
   * Drop a value whose grace period ended. Residency, not content: the index
   * and journal do not move (#936). The residency module already refused a
   * non-removable value, so only removable map values reach this effect.
   */
  const dropResidentValue = (key: ResidencyKey): void => {
    const id = key.entityId;
    const field = componentField(key.component);
    const extra = values.get(id);
    if (extra === undefined) return;
    const value = extra[field];
    if (value === undefined) return;

    const { [field]: _dropped, ...remaining } = extra;
    if (Object.keys(remaining).length === 0) values.delete(id);
    else values.set(id, remaining);
    composedRows.delete(id);
    notify();
  };

  /** Read one component through the seam. */
  const readOne = async (id: string, component: string): Promise<Entity | null> =>
    options?.readComponent?.(id, component) ?? null;

  /**
   * Install a read. A known component is a residency move; an unknown one is a
   * store install that derives a whole entry.
   */
  const installComponent = (id: string, component: string, loaded: Entity): boolean => {
    const field = componentField(component);
    const adopted = withAdoptedMapFields(loaded);
    const value = adopted.data.fields[field];
    if (value === undefined) return false;

    const entry = index.get(id);
    if (entry !== undefined && entry.components.includes(component)) {
      // A leaf or platform value is already in the entry; a map value is the
      // only one a read can still install.
      if (entry.fields[field] !== undefined) {
        replayBufferedWrites(id);
        return true;
      }
      // A loaded value can be a map or, after a shape-changing write, a leaf.
      // Rebuilding the base row from the loaded field lets each land where its
      // shape says it belongs, and keeps an open overlay's base in step.
      const base = baseStateOf(id);
      const current = base?.row ?? rowFromEntry(entry, values.get(id));
      const row: Entity = {
        ...current,
        data: { fields: { ...current.data.fields, [field]: value } },
      };
      if (overlaidBase.has(id)) {
        overlaidBase.set(id, baseAfter(base ?? NO_CARRIED, row, NO_WRITTEN, []));
        deriveIndex(id);
      } else {
        setIndexedRow(id, row, base ?? NO_CARRIED);
      }
      replayBufferedWrites(id);
      notify();
      return true;
    }

    const base = baseStateOf(id);
    const previous = base?.row ?? null;
    // The store hands over a whole row; values the replica already holds are
    // its own data, so the base wins and the install only fills what it lacks.
    const fields = { ...adopted.data.fields, ...previous?.data.fields };
    const row: Entity = {
      ...(previous ?? adopted),
      id,
      model: adopted.model,
      data: { fields },
      exists: adopted.exists,
      created_hlc: adopted.created_hlc,
      updated_hlc: adopted.updated_hlc,
      deleted_hlc: adopted.deleted_hlc,
      last_gsn: Math.max(previous?.last_gsn ?? 0, adopted.last_gsn),
    };
    // The adopted row fills in what it brings; it does not drop a component the
    // row already carried, whose value may simply not be in memory.
    if (overlaidBase.has(id)) {
      overlaidBase.set(id, baseAfter(base ?? NO_CARRIED, row, NO_WRITTEN, []));
      deriveIndex(id);
    } else {
      setIndexedRow(id, row, base ?? NO_CARRIED);
    }
    replayBufferedWrites(id);
    notify();
    return true;
  };

  /** A cold read for one component that nobody else is already running. */
  const startRead = (
    reads: Map<string, PendingRead>,
    id: string,
    component: string,
  ): PendingRead => {
    const pending: PendingRead = { cancelled: false, promise: Promise.resolve() };
    reads.set(component, pending);
    pending.promise = (async (): Promise<void> => {
      try {
        const loaded = await readOne(id, component).finally(() => {
          // Out of flight on every path, success or failure: a rejected read
          // must not poison the component, and it must not leave later writes
          // buffering behind a read that will never install.
          settleRead(id, component, pending);
        });
        if (pending.cancelled) return;
        // A read that installs nothing still leaves the writes that waited
        // behind it: they are content, and none of them may be dropped.
        const installed = loaded !== null && installComponent(id, component, loaded);
        if (!installed && replayBufferedWrites(id)) notify();
      } catch (thrown) {
        if (replayBufferedWrites(id)) notify();
        throw thrown;
      }
    })();
    return pending;
  };

  /**
   * Materialize one component under a hold. The hold is taken before the
   * store read, so nothing can drop the value between reading and installing
   * it, and it is released by the caller once the read has settled.
   */
  const materialize = async (id: string, component: string): Promise<void> => {
    const release = residency.hold({ entityId: id, component });
    try {
      // A resident value is shared, not re-read; holding it refreshes its
      // grace period, which is what makes a remount inside the TTL free.
      if (isComponentResident(id, component)) return;
      let reads = inFlightReads.get(id);
      if (reads === undefined) inFlightReads.set(id, (reads = new Map()));
      const pending = reads.get(component) ?? startRead(reads, id, component);
      await pending.promise;
    } finally {
      release();
      // A read that installed nothing leaves no value to keep, so it leaves no
      // residency entry behind either.
      if (!isComponentResident(id, component)) residency.remove({ entityId: id, component });
    }
  };

  const isComponentResident = (id: string, component: string): boolean => {
    const row = viewOf(id);
    return row !== null && row.data.fields[componentField(component)] !== undefined;
  };

  /** Whether the replica holds a value for every component `row` carries. */
  const fullyResident = (row: Entity): boolean =>
    componentsOf(row).every((component) => isComponentResident(row.id, component));

  const residentComponents = (id: string): readonly string[] => {
    const row = viewOf(id);
    return row === null ? [] : componentsOf(row);
  };

  /**
   * The selected components the row carries but holds no value for. A selected
   * component the row does not carry is not missing: it has no value to supply.
   */
  const carriedButAbsent = (id: string, components: readonly string[]): readonly string[] => {
    const carried = index.get(id)?.components ?? [];
    return [...new Set(components)].filter(
      (component) => carried.includes(component) && !isComponentResident(id, component),
    );
  };

  const throwIfMissing = (id: string, components: readonly string[]): void => {
    const missing = carriedButAbsent(id, components);
    if (missing.length > 0) throw new MissingComponentError(id, missing);
  };

  const read = async (id: string, components: readonly string[]): Promise<Entity | null> => {
    await Promise.all(components.map((component) => materialize(id, component)));
    const row = get(id) ?? null;
    if (row === null) return null;
    throwIfMissing(id, components);
    return row;
  };

  /**
   * Hold every value before reading any of them, so nothing a long-lived reader
   * depends on can lose its hold between the read installing it and this hold
   * replacing the read's own one. A component the read installs nothing for
   * keeps no hold: there is no value to hold.
   */
  const hold = async (id: string, components: readonly string[]): Promise<Release> => {
    /** A hold on a value that never arrived leaves no residency entry behind. */
    const dropEmptyHold = (entityId: string, component: string): void => {
      if (!isComponentResident(entityId, component)) {
        residency.remove({ entityId, component });
      }
    };
    const holds: { component: string; release: Release }[] = [];
    for (const component of new Set(components)) {
      holds.push({ component, release: residency.hold({ entityId: id, component }) });
    }
    try {
      await Promise.all(holds.map(({ component }) => materialize(id, component)));
      throwIfMissing(id, components);
    } catch (thrown) {
      for (const { component, release } of holds) {
        release();
        dropEmptyHold(id, component);
      }
      throw thrown;
    }
    const held: Release[] = [];
    for (const { component, release } of holds) {
      if (isComponentResident(id, component)) {
        held.push(release);
        continue;
      }
      release();
      dropEmptyHold(id, component);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const release of held) release();
    };
  };

  const componentVersion = (id: string, component: string): number | undefined => {
    // An optimistic write is at the declaration it was validated against.
    const writes = overlay.get(id);
    if (
      writes?.some(
        (write) =>
          isComponentUpdate(write.update) &&
          write.update.method !== "drop" &&
          write.update.component === component,
      ) === true
    ) {
      return declaredVersion(component);
    }
    return index.get(id)?.versions[component];
  };

  return {
    get revision() {
      return revision;
    },
    get changeFloor() {
      return changeFloor;
    },
    get,
    base: (id) => {
      const base = overlaidBase.get(id);
      return base === undefined ? (viewOf(id) ?? undefined) : (base.row ?? undefined);
    },
    iterate,
    fullyResident,
    read,
    hold,
    isComponentResident,
    residentComponents,
    componentVersion,
    changesSince,
    stats,
    bytes,
    relationships: (query: RelationshipQuery): readonly string[] => {
      if (query.sourceId !== undefined) {
        return index.edgeTargets(query.as, query.type, query.sourceId);
      }
      if (query.targetId !== undefined) {
        return index.edgeSources(query.as, query.type, query.targetId);
      }
      return [];
    },
    components: (component) => index.idsWithComponent(component),
    memberships: (query: MembershipQuery): readonly string[] => {
      if (query.groupId !== undefined) return index.groupMembers(query.groupId);
      if (query.entityId !== undefined) return index.entityGroups(query.entityId);
      return [];
    },
    membershipRows: (entityId?: string) => index.membershipRows(entityId),
    membershipLinks: (entityId: string): readonly MembershipLink[] =>
      index.membershipRows(entityId).map(({ membershipId, groupId }) => ({
        membershipId,
        groupId,
      })),
    ingest,
    optimistic,
    discard,
    load,
    toRecord,
    evict,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
};
