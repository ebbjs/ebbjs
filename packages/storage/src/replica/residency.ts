/**
 * Component residency: one counted hold per `(entity, component)` value, and
 * the one grace period that decides when a value no longer held may leave
 * memory.
 *
 * A read takes a hold before using a component and releases it when the read
 * is done or, for a subscription, when it ends. Several holds can share one
 * resident value. A removable value with no effective hold enters grace and
 * leaves when that period elapses; an atomic or `ebb/*` value never enters
 * grace, because its shape is read by a filter or sort and it must stay while
 * the row does. There is no cap and no eviction by size: memory is reclaimed
 * because subscriptions end (#933).
 *
 * The module never reads or stores values — it decides residency, and
 * `onDrop` is where the owner removes a value whose grace ended. Holds exist
 * separately from value presence: a cold read may hold a key before its value
 * arrives, and `remove` marks a value absent while preserving outstanding
 * holds so later releases stay balanced.
 *
 * Row state is not an input. A row's `exists` and `deleted` bits never change
 * residency: a tombstone and a placeholder keep their entry and carried set
 * and follow the same holds and grace period as a live row (#979, ADR 0007
 * decisions 1, 6, 7).
 */

export const DEFAULT_RESIDENCY_TTL_MS = 60_000;

/** The value a hold claims: one component of one entity. */
export interface ResidencyKey {
  readonly entityId: string;
  readonly component: string;
}

/**
 * Timer seam. The default uses the host's `setTimeout` / `clearTimeout`.
 *
 * The armed handle is opaque: Node hands back a `Timeout`, a browser and React
 * Native a number, and the module only ever gives one back to the same
 * `ResidencyTimers` that armed it. Naming a concrete handle type would force
 * every other host to forge one.
 */
export interface ResidencyTimers {
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

/** Drops one hold. Idempotent: a second call does nothing. */
export type Release = () => void;

export interface ResidencyOptions {
  /**
   * How long a removable value stays resident after its last hold is
   * released. Defaults to {@link DEFAULT_RESIDENCY_TTL_MS}. A non-positive or
   * non-finite value disables expiry, so an unheld removable value stays
   * resident until a later hold.
   */
  readonly residencyTtlMs?: number;
  /** Timer seam. Defaults to the host `setTimeout` / `clearTimeout`. */
  readonly timers?: ResidencyTimers;
  /** Millisecond clock for grace age. Defaults to `Date.now`. */
  readonly now?: () => number;
  /**
   * Called with the key when the grace period elapses with no effective hold:
   * the owner drops the value there. Never called while a hold or overlay hold
   * is live, and never for a value whose shape refuses removal.
   */
  readonly onDrop?: (key: ResidencyKey) => void;
}

/** Residency counts for one component name. */
export interface ComponentResidencyStats {
  /** Keys of this component with at least one live hold or overlay hold. */
  readonly held: number;
  /** Keys of this component with no effective hold, waiting out grace. */
  readonly inGrace: number;
  /** Age of this component's longest-in-grace key, or 0 when none is. */
  readonly oldestInGraceMs: number;
}

/** Residency counts for leak visibility, overall and per component. */
export interface ResidencyStats {
  /** Keys with at least one live hold or overlay hold. */
  readonly held: number;
  /** Keys with no effective hold, waiting out their grace period. */
  readonly inGrace: number;
  /**
   * Keys the module tracks: held plus inGrace. The owner removes a key when
   * its value is gone, so a key counted here is one the replica is keeping a
   * value, or a hold, for.
   */
  readonly resident: number;
  /** Armed grace timers, one per in-grace key while expiry is enabled. */
  readonly timers: number;
  /** Age of the longest-in-grace key, or 0 when nothing is in grace. */
  readonly oldestInGraceMs: number;
  /**
   * The same counts per component name. A key names one component of one
   * entity, so this is where "who is holding the bodies" is answerable.
   */
  readonly byComponent: Readonly<Record<string, ComponentResidencyStats>>;
}

export interface Residency {
  /**
   * Take a counted hold on `key`. A resident value is shared, not re-read; a
   * key in grace cancels its pending expiry. The returned release is
   * single-shot, so releasing twice cannot free a peer's hold, and a release
   * whose key was reset or replaced is a no-op.
   */
  hold(key: ResidencyKey): Release;
  /**
   * Report that `key`'s value became resident, with the shape verdict that
   * decides whether it may leave memory. With no effective hold a removable
   * value enters grace directly; a non-removable value is refused and never
   * timed.
   */
  becameResident(key: ResidencyKey, removable: boolean): void;
  /** Take the row's overlay hold while an optimistic overlay is open. */
  takeOverlayHold(entityId: string): void;
  /**
   * Release the row's overlay hold, re-evaluating the ordinary rule: an unheld
   * removable value enters grace, a non-removable one leaves tracking.
   */
  releaseOverlayHold(entityId: string): void;
  /**
   * Mark `key`'s value absent and cancel its grace period, preserving
   * outstanding holds so later releases stay balanced. The key is discarded
   * once its hold count is zero.
   */
  remove(key: ResidencyKey): void;
  /** Clear every key, hold, overlay hold and timer; stale releases become no-ops. */
  reset(): void;
  /** Live holds on `key`; overlay holds are internal and not counted here. */
  holdsOf(key: ResidencyKey): number;
  stats(): ResidencyStats;
}

/** `(entity, component)`; the separator cannot occur in either. */
const KEY_SEPARATOR = "\u0000";
const keyOf = (key: ResidencyKey): string => `${key.entityId}${KEY_SEPARATOR}${key.component}`;

/**
 * The one lifetime policy both stages of residency read: a component value's
 * grace period, and the inactive query result holding the values it read.
 * `Infinity` disables expiry, so no timer is armed at all.
 */
export const residencyTtlOf = (ttlMs: number | undefined): number => {
  if (ttlMs === undefined) return DEFAULT_RESIDENCY_TTL_MS;
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) return Number.POSITIVE_INFINITY;
  return ttlMs;
};

/** A pending expiry must not keep a Node process alive. */
export const unrefTimer = (timer: unknown): void => {
  if (typeof timer === "object" && timer !== null && "unref" in timer) {
    const unref = (timer as { unref?: unknown }).unref;
    if (typeof unref === "function") unref.call(timer);
  }
};

/** The handle the host's `clearTimeout` wants back, named only inside the default. */
type HostHandle = ReturnType<typeof setTimeout>;

const defaultTimers: ResidencyTimers = {
  setTimeout: (callback, delayMs) => {
    const handle = setTimeout(callback, delayMs);
    unrefTimer(handle);
    return handle;
  },
  clearTimeout: (handle) => clearTimeout(handle as HostHandle),
};

type ResidencyState = "absent" | "held" | "inGrace";
type ResidencyEffect = "keep" | "schedule-expiry" | "drop" | "refuse";
type ResidencyEvent = "arrive" | "reconcile" | "expire";

interface TransitionInput {
  readonly resident: boolean;
  readonly removable: boolean;
  /** External holds plus the row's overlay hold. */
  readonly effectiveHolds: number;
  readonly event: ResidencyEvent;
}

interface TransitionResult {
  readonly state: ResidencyState;
  readonly effect: ResidencyEffect;
}

/**
 * The pure residency transition. States are absent, held and in grace; the
 * effect says what the module does next. A non-removable value refuses
 * removal rather than entering grace or timing out.
 */
const transition = ({
  resident,
  removable,
  effectiveHolds,
  event,
}: TransitionInput): TransitionResult => {
  if (event === "expire") {
    if (!removable) return { state: "absent", effect: "refuse" };
    if (effectiveHolds > 0) return { state: "held", effect: "keep" };
    if (!resident) return { state: "absent", effect: "keep" };
    return { state: "absent", effect: "drop" };
  }
  if (effectiveHolds > 0) return { state: "held", effect: "keep" };
  if (!resident) return { state: "absent", effect: "keep" };
  if (!removable) return { state: "absent", effect: "refuse" };
  return { state: "inGrace", effect: "schedule-expiry" };
};

/** `ComponentResidencyStats` while the one pass over the entries fills it in. */
interface MutableResidencyCounts {
  held: number;
  inGrace: number;
  oldestInGraceMs: number;
}

interface ResidencyEntry {
  readonly key: ResidencyKey;
  /** External holds, not counting an overlay hold. */
  holds: number;
  /** Whether the value itself is in memory; holds can outlive presence. */
  resident: boolean;
  /** The shape verdict stored when the value arrived. */
  removable: boolean;
  /** Whether the entry is waiting out grace. */
  inGrace: boolean;
  /** Clock time the entry entered grace; `null` while held or absent. */
  graceSince: number | null;
  /**
   * The armed handle, boxed so "nothing pending" is distinguishable from a host
   * whose `setTimeout` returned `undefined`: an unarmed timer is `null`, while a
   * box that exists is a timer that ran, whatever the host handed back.
   */
  timer: { readonly handle: unknown } | null;
  /**
   * Bumped whenever a pending timer is cancelled or re-armed. An expiry carries
   * the generation it was armed for, so a callback that was already dispatched
   * cannot drop a value that has been re-held, put under an overlay hold, or
   * replaced since.
   */
  generation: number;
}

export const createResidency = (options?: ResidencyOptions): Residency => {
  const residencyTtlMs = residencyTtlOf(options?.residencyTtlMs);
  const timers = options?.timers ?? defaultTimers;
  // Late-bound: `?? Date.now` would capture the function that existed when the
  // module was built, so a clock installed afterwards would be ignored and a
  // grace age would be measured against the wrong one.
  const now = options?.now ?? (() => Date.now());
  const entries = new Map<string, ResidencyEntry>();
  const overlayHolds = new Set<string>();

  /**
   * Generation numbers are unique across the module, not per entry: a callback
   * from a removed or replaced claim still carries its own number, so it can
   * never match the entry that later took its place.
   */
  let nextGeneration = 0;

  const effectiveHoldsOf = (entry: ResidencyEntry): number =>
    entry.holds + (overlayHolds.has(entry.key.entityId) ? 1 : 0);

  const clearTimer = (entry: ResidencyEntry): void => {
    if (entry.timer === null) return;
    timers.clearTimeout(entry.timer.handle);
    entry.timer = null;
    entry.generation = ++nextGeneration;
  };

  const expire = (id: string, entry: ResidencyEntry, generation: number): void => {
    if (entries.get(id) !== entry) return;
    if (entry.generation !== generation) return;
    entry.timer = null;
    const result = transition({
      resident: entry.resident,
      removable: entry.removable,
      effectiveHolds: effectiveHoldsOf(entry),
      event: "expire",
    });
    if (result.effect === "drop") {
      entry.inGrace = false;
      entry.graceSince = null;
      entries.delete(id);
      options?.onDrop?.(entry.key);
      return;
    }
    entry.generation = ++nextGeneration;
    reconcile(id, entry, "reconcile");
  };

  const reconcile = (id: string, entry: ResidencyEntry, event: ResidencyEvent): void => {
    const result = transition({
      resident: entry.resident,
      removable: entry.removable,
      effectiveHolds: effectiveHoldsOf(entry),
      event,
    });
    if (result.effect === "schedule-expiry") {
      entry.inGrace = true;
      if (entry.graceSince === null) entry.graceSince = now();
      if (entry.timer === null && Number.isFinite(residencyTtlMs)) {
        const generation = ++nextGeneration;
        entry.generation = generation;
        entry.timer = {
          handle: timers.setTimeout(() => expire(id, entry, generation), residencyTtlMs),
        };
      }
      return;
    }
    clearTimer(entry);
    entry.inGrace = false;
    entry.graceSince = null;
    if (result.effect === "refuse" || result.state === "absent") {
      entries.delete(id);
    }
  };

  const reconcileRow = (entityId: string): void => {
    const rowEntries = [...entries.values()].filter((entry) => entry.key.entityId === entityId);
    for (const entry of rowEntries) {
      if (entries.get(keyOf(entry.key)) !== entry) continue;
      reconcile(keyOf(entry.key), entry, "reconcile");
    }
  };

  const entryFor = (key: ResidencyKey): ResidencyEntry => {
    const id = keyOf(key);
    let entry = entries.get(id);
    if (entry === undefined) {
      entry = {
        key,
        holds: 0,
        resident: false,
        removable: false,
        inGrace: false,
        graceSince: null,
        timer: null,
        generation: 0,
      };
      entries.set(id, entry);
    }
    return entry;
  };

  const hold = (key: ResidencyKey): Release => {
    const id = keyOf(key);
    const entry = entryFor(key);
    entry.holds += 1;
    reconcile(id, entry, "reconcile");
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (entries.get(id) !== entry) return;
      if (entry.holds === 0) return;
      entry.holds -= 1;
      if (entry.holds === 0) reconcile(id, entry, "reconcile");
    };
  };

  const becameResident = (key: ResidencyKey, removable: boolean): void => {
    const id = keyOf(key);
    const entry = entryFor(key);
    entry.resident = true;
    entry.removable = removable;
    clearTimer(entry);
    entry.inGrace = false;
    entry.graceSince = null;
    reconcile(id, entry, "arrive");
  };

  const remove = (key: ResidencyKey): void => {
    const id = keyOf(key);
    const entry = entries.get(id);
    if (entry === undefined) return;
    clearTimer(entry);
    entry.resident = false;
    entry.inGrace = false;
    entry.graceSince = null;
    if (entry.holds === 0) entries.delete(id);
  };

  const reset = (): void => {
    for (const entry of entries.values()) {
      clearTimer(entry);
      entry.generation = ++nextGeneration;
    }
    entries.clear();
    overlayHolds.clear();
  };

  const stats = (): ResidencyStats => {
    const at = now();
    let held = 0;
    let inGrace = 0;
    let armed = 0;
    let oldestInGraceMs = 0;
    const byComponent: Record<string, MutableResidencyCounts> = {};
    const bucketOf = (component: string): MutableResidencyCounts =>
      (byComponent[component] ??= { held: 0, inGrace: 0, oldestInGraceMs: 0 });
    for (const entry of entries.values()) {
      const bucket = bucketOf(entry.key.component);
      if (effectiveHoldsOf(entry) > 0) {
        held += 1;
        bucket.held += 1;
      } else {
        inGrace += 1;
        bucket.inGrace += 1;
        if (entry.graceSince !== null) {
          const age = at - entry.graceSince;
          oldestInGraceMs = Math.max(oldestInGraceMs, age);
          bucket.oldestInGraceMs = Math.max(bucket.oldestInGraceMs, age);
        }
      }
      if (entry.timer !== null) armed += 1;
    }
    return {
      held,
      inGrace,
      resident: entries.size,
      timers: armed,
      oldestInGraceMs,
      byComponent,
    };
  };

  return {
    hold,
    becameResident,
    takeOverlayHold: (entityId) => {
      if (overlayHolds.has(entityId)) return;
      overlayHolds.add(entityId);
      reconcileRow(entityId);
    },
    releaseOverlayHold: (entityId) => {
      if (!overlayHolds.delete(entityId)) return;
      reconcileRow(entityId);
    },
    remove,
    reset,
    holdsOf: (key) => entries.get(keyOf(key))?.holds ?? 0,
    stats,
  };
};
