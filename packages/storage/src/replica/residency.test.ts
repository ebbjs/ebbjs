/**
 * Unit tests for the residency module. The module is pure bookkeeping: these
 * tests inject a manual clock and timer queue so grace, remount, overlay-hold
 * and stale-timer behaviour are asserted without real time or storage.
 */

import { describe, expect, it, vi } from "vitest";

import {
  createResidency,
  DEFAULT_RESIDENCY_TTL_MS,
  type Residency,
  type ResidencyKey,
  type ResidencyOptions,
  type ResidencyTimers,
} from "./residency";

const content = (entityId = "n_1"): ResidencyKey => ({ entityId, component: "note/content" });
const title = (entityId = "n_1"): ResidencyKey => ({ entityId, component: "note/title" });

interface Harness {
  readonly residency: Residency;
  advance(ms: number): void;
  /** Invoke a scheduled callback the module has already cancelled. */
  fireStale(index: number): void;
  readonly scheduled: readonly (() => void)[];
}

/**
 * Manual clock + timer queue. `advance(ms)` fires every timer due within the
 * window in due order. A cancelled timer is dropped from the queue but stays
 * in `scheduled`, so a test can dispatch one the module thinks is gone.
 */
const mkHarnessWith = (
  dependencies: Pick<ResidencyOptions, "onDrop"> & { residencyTtlMs?: number } = {},
): Harness => {
  let clock = 0;
  let nextId = 1;
  const tasks = new Map<number, { at: number; fn: () => void }>();
  const scheduled: (() => void)[] = [];
  const timers: ResidencyTimers = {
    setTimeout: (fn, delayMs) => {
      const id = nextId++;
      tasks.set(id, { at: clock + delayMs, fn });
      scheduled.push(fn);
      return id;
    },
    clearTimeout: (handle) => {
      tasks.delete(handle as unknown as number);
    },
  };
  const advance = (ms: number): void => {
    const target = clock + ms;
    for (;;) {
      const due = [...tasks.entries()]
        .filter(([, task]) => task.at <= target)
        .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (due === undefined) break;
      tasks.delete(due[0]);
      clock = due[1].at;
      due[1].fn();
    }
    clock = target;
  };
  const residency = createResidency({ ...dependencies, timers, now: () => clock });
  return {
    residency,
    advance,
    fireStale: (index) => scheduled[index]?.(),
    scheduled,
  };
};

const mkHarness = (residencyTtlMs?: number): Harness => mkHarnessWith({ residencyTtlMs });

describe("createResidency", () => {
  it("shares one value between two holds and enters grace on the last release", () => {
    const drops = vi.fn();
    const { residency, advance } = mkHarnessWith({ onDrop: drops });
    const key = content();

    const releaseA = residency.hold(key);
    const releaseB = residency.hold(key);
    residency.becameResident(key, true);

    expect(residency.holdsOf(key)).toBe(2);
    expect(residency.stats()).toEqual({
      held: 1,
      inGrace: 0,
      resident: 1,
      timers: 0,
      oldestInGraceMs: 0,
      byComponent: { "note/content": { held: 1, inGrace: 0, oldestInGraceMs: 0 } },
    });

    releaseA();
    expect(residency.holdsOf(key)).toBe(1);
    expect(residency.stats()).toMatchObject({ held: 1, inGrace: 0, timers: 0 });

    releaseB();
    expect(residency.holdsOf(key)).toBe(0);
    expect(residency.stats()).toMatchObject({ held: 0, inGrace: 1, resident: 1, timers: 1 });

    advance(DEFAULT_RESIDENCY_TTL_MS - 1);
    expect(drops).not.toHaveBeenCalled();

    advance(1);
    expect(drops).toHaveBeenCalledTimes(1);
    expect(drops).toHaveBeenCalledWith(key);
    expect(residency.stats()).toEqual({
      held: 0,
      inGrace: 0,
      resident: 0,
      timers: 0,
      oldestInGraceMs: 0,
      byComponent: {},
    });
  });

  it("moves absent -> held -> in grace -> absent with default 60s grace", () => {
    const drops = vi.fn();
    const { residency, advance } = mkHarnessWith({ onDrop: drops });
    const key = content();

    expect(DEFAULT_RESIDENCY_TTL_MS).toBe(60_000);
    expect(residency.stats().resident).toBe(0);

    const release = residency.hold(key);
    expect(residency.stats()).toMatchObject({ held: 1, inGrace: 0, resident: 1 });
    residency.becameResident(key, true);

    release();
    advance(DEFAULT_RESIDENCY_TTL_MS - 1);
    expect(residency.stats()).toMatchObject({
      held: 0,
      inGrace: 1,
      resident: 1,
      timers: 1,
      oldestInGraceMs: DEFAULT_RESIDENCY_TTL_MS - 1,
    });
    expect(drops).not.toHaveBeenCalled();

    advance(1);
    expect(residency.stats().resident).toBe(0);
    expect(drops).toHaveBeenCalledTimes(1);
  });

  it("arms grace on the last release, not an earlier one", () => {
    const { residency, advance } = mkHarness();
    const key = content();
    const releaseA = residency.hold(key);
    const releaseB = residency.hold(key);
    residency.becameResident(key, true);

    releaseA();
    expect(residency.holdsOf(key)).toBe(1);
    expect(residency.stats().timers).toBe(0);

    advance(DEFAULT_RESIDENCY_TTL_MS * 10);
    expect(residency.stats().resident).toBe(1);

    releaseB();
    expect(residency.stats()).toMatchObject({
      held: 0,
      inGrace: 1,
      resident: 1,
      timers: 1,
    });

    advance(DEFAULT_RESIDENCY_TTL_MS);
    expect(residency.stats().resident).toBe(0);
  });

  it("cancels grace on a remount inside the TTL", () => {
    const { residency, advance } = mkHarness();
    const key = content();

    residency.hold(key)();
    residency.becameResident(key, true);
    residency.hold(key)();
    advance(DEFAULT_RESIDENCY_TTL_MS / 2);
    expect(residency.stats().timers).toBe(1);

    const release = residency.hold(key);
    expect(residency.holdsOf(key)).toBe(1);
    expect(residency.stats()).toMatchObject({ held: 1, inGrace: 0, timers: 0 });

    advance(DEFAULT_RESIDENCY_TTL_MS * 2);
    expect(residency.stats().resident).toBe(1);

    release();
    advance(DEFAULT_RESIDENCY_TTL_MS);
    expect(residency.stats().resident).toBe(0);
  });

  it("honours a configured residency TTL", () => {
    const { residency, advance } = mkHarness(5_000);
    const key = content();

    residency.hold(key)();
    residency.becameResident(key, true);
    advance(4_999);
    expect(residency.stats().resident).toBe(1);

    advance(1);
    expect(residency.stats().resident).toBe(0);
  });

  it("keeps an unheld value resident indefinitely when expiry is disabled", () => {
    const drops = vi.fn();
    const { residency, advance } = mkHarnessWith({
      residencyTtlMs: Number.POSITIVE_INFINITY,
      onDrop: drops,
    });
    const key = content();

    residency.hold(key)();
    residency.becameResident(key, true);
    advance(DEFAULT_RESIDENCY_TTL_MS * 100);

    expect(residency.stats()).toEqual({
      held: 0,
      inGrace: 1,
      resident: 1,
      timers: 0,
      oldestInGraceMs: DEFAULT_RESIDENCY_TTL_MS * 100,
      byComponent: {
        "note/content": {
          held: 0,
          inGrace: 1,
          oldestInGraceMs: DEFAULT_RESIDENCY_TTL_MS * 100,
        },
      },
    });
    expect(drops).not.toHaveBeenCalled();
  });

  it("tracks a hold before its value arrives and discards it if nothing lands", () => {
    const { residency } = mkHarness();
    const key = content();

    const release = residency.hold(key);
    expect(residency.holdsOf(key)).toBe(1);
    expect(residency.stats()).toMatchObject({ held: 1, inGrace: 0, resident: 1 });

    release();
    expect(residency.stats().resident).toBe(0);
  });

  it("enters grace directly when a removable value arrives with no hold", () => {
    const drops = vi.fn();
    const { residency, advance } = mkHarnessWith({ onDrop: drops });
    const key = content();

    residency.becameResident(key, true);

    expect(residency.stats()).toMatchObject({
      held: 0,
      inGrace: 1,
      resident: 1,
      timers: 1,
    });
    advance(DEFAULT_RESIDENCY_TTL_MS);
    expect(drops).toHaveBeenCalledWith(key);
  });

  it("cannot free a peer's hold with a double release", () => {
    const drops = vi.fn();
    const { residency, advance } = mkHarnessWith({ onDrop: drops });
    const key = content();
    const releaseA = residency.hold(key);
    const releaseB = residency.hold(key);
    residency.becameResident(key, true);

    releaseA();
    releaseA();

    expect(residency.holdsOf(key)).toBe(1);
    expect(residency.stats().timers).toBe(0);
    advance(DEFAULT_RESIDENCY_TTL_MS * 10);
    expect(residency.stats().resident).toBe(1);
    expect(drops).not.toHaveBeenCalled();

    releaseB();
    advance(DEFAULT_RESIDENCY_TTL_MS);
    expect(drops).toHaveBeenCalledTimes(1);
  });

  it("never drops a held value from a stale timer", () => {
    const drops = vi.fn();
    const { residency, advance, fireStale } = mkHarnessWith({ onDrop: drops });
    const key = content();

    residency.hold(key)();
    residency.becameResident(key, true);
    expect(residency.stats().timers).toBe(1);
    const release = residency.hold(key);

    fireStale(0);

    expect(residency.stats()).toMatchObject({ held: 1, inGrace: 0, resident: 1 });
    expect(residency.holdsOf(key)).toBe(1);
    expect(drops).not.toHaveBeenCalled();

    release();
    advance(DEFAULT_RESIDENCY_TTL_MS);
    expect(drops).toHaveBeenCalledTimes(1);
  });

  it("cannot drop a re-held value from a stale timer", () => {
    const drops = vi.fn();
    const { residency, advance, fireStale, scheduled } = mkHarnessWith({ onDrop: drops });
    const key = content();

    residency.hold(key)();
    residency.becameResident(key, true);
    residency.hold(key)();
    expect(scheduled).toHaveLength(2);
    expect(residency.stats().timers).toBe(1);

    fireStale(0);

    expect(residency.stats()).toMatchObject({ held: 0, inGrace: 1, resident: 1 });
    expect(drops).not.toHaveBeenCalled();

    advance(DEFAULT_RESIDENCY_TTL_MS - 1);
    expect(residency.stats().resident).toBe(1);

    advance(1);
    expect(residency.stats().resident).toBe(0);
    expect(drops).toHaveBeenCalledTimes(1);
  });

  it("refuses an atomic or ebb/* value: it never enters grace or times out", () => {
    const drops = vi.fn();
    const { residency, advance, scheduled } = mkHarnessWith({ onDrop: drops });
    const key = title();

    residency.becameResident(key, false);

    expect(residency.stats()).toEqual({
      held: 0,
      inGrace: 0,
      resident: 0,
      timers: 0,
      oldestInGraceMs: 0,
      byComponent: {},
    });
    expect(scheduled).toHaveLength(0);
    advance(DEFAULT_RESIDENCY_TTL_MS * 10);
    expect(drops).not.toHaveBeenCalled();
  });

  it("counts a hold on a non-removable value while live, then drops the key on release", () => {
    const drops = vi.fn();
    const { residency, advance, scheduled } = mkHarnessWith({ onDrop: drops });
    const key = title();

    const release = residency.hold(key);
    residency.becameResident(key, false);
    expect(residency.stats()).toMatchObject({ held: 1, inGrace: 0, resident: 1 });

    release();

    expect(residency.stats()).toEqual({
      held: 0,
      inGrace: 0,
      resident: 0,
      timers: 0,
      oldestInGraceMs: 0,
      byComponent: {},
    });
    expect(scheduled).toHaveLength(0);
    advance(DEFAULT_RESIDENCY_TTL_MS * 10);
    expect(drops).not.toHaveBeenCalled();
  });

  it("refuses a value whose shape becomes non-removable while in grace", () => {
    const drops = vi.fn();
    const { residency, advance } = mkHarnessWith({ onDrop: drops });
    const key = content();

    residency.becameResident(key, true);
    expect(residency.stats()).toMatchObject({ inGrace: 1, timers: 1 });

    residency.becameResident(key, false);
    expect(residency.stats().resident).toBe(0);
    advance(DEFAULT_RESIDENCY_TTL_MS * 10);
    expect(drops).not.toHaveBeenCalled();
  });

  it("takes an overlay hold on a row, then starts grace when it is released", () => {
    const drops = vi.fn();
    const { residency, advance } = mkHarnessWith({ onDrop: drops });
    const key = content();
    const entityId = key.entityId;

    residency.becameResident(key, true);
    expect(residency.stats()).toMatchObject({ held: 0, inGrace: 1, timers: 1 });

    residency.takeOverlayHold(entityId);
    expect(residency.stats()).toMatchObject({ held: 1, inGrace: 0, timers: 0 });
    advance(DEFAULT_RESIDENCY_TTL_MS * 10);
    expect(residency.stats().resident).toBe(1);
    expect(drops).not.toHaveBeenCalled();

    residency.releaseOverlayHold(entityId);
    expect(residency.stats()).toMatchObject({ held: 0, inGrace: 1, timers: 1 });
    advance(DEFAULT_RESIDENCY_TTL_MS);
    expect(drops).toHaveBeenCalledTimes(1);
  });

  it("takes an overlay hold on a value that becomes resident while the overlay is already open", () => {
    const drops = vi.fn();
    const { residency, advance } = mkHarnessWith({ onDrop: drops });
    const key = content();

    residency.takeOverlayHold(key.entityId);
    residency.becameResident(key, true);
    expect(residency.stats()).toMatchObject({ held: 1, inGrace: 0, timers: 0 });

    advance(DEFAULT_RESIDENCY_TTL_MS * 10);
    expect(drops).not.toHaveBeenCalled();

    residency.releaseOverlayHold(key.entityId);
    advance(DEFAULT_RESIDENCY_TTL_MS);
    expect(drops).toHaveBeenCalledTimes(1);
  });

  it("keeps an overlay hold idempotent and makes release on an unheld row a no-op", () => {
    const { residency } = mkHarness();
    const key = content();

    residency.becameResident(key, true);
    residency.releaseOverlayHold(key.entityId);
    residency.takeOverlayHold(key.entityId);
    residency.takeOverlayHold(key.entityId);
    expect(residency.stats()).toMatchObject({ held: 1, resident: 1 });

    residency.releaseOverlayHold(key.entityId);
    expect(residency.stats()).toMatchObject({ inGrace: 1, resident: 1 });
    residency.releaseOverlayHold(key.entityId);
    expect(residency.stats()).toMatchObject({ inGrace: 1, resident: 1 });
  });

  it("removes a value absent, cancels grace and preserves outstanding holds", () => {
    const drops = vi.fn();
    const { residency, advance } = mkHarnessWith({ onDrop: drops });
    const key = content();
    const releaseA = residency.hold(key);
    const releaseB = residency.hold(key);
    residency.becameResident(key, true);

    residency.remove(key);

    // The value is gone from the view, but the live holds still have to balance.
    expect(residency.holdsOf(key)).toBe(2);
    expect(residency.stats()).toMatchObject({ held: 1, resident: 1, timers: 0 });
    advance(DEFAULT_RESIDENCY_TTL_MS * 10);
    expect(drops).not.toHaveBeenCalled();

    releaseA();
    expect(residency.holdsOf(key)).toBe(1);
    expect(residency.stats()).toMatchObject({ held: 1, resident: 1 });

    releaseB();
    expect(residency.holdsOf(key)).toBe(0);
    expect(residency.stats().resident).toBe(0);
    expect(drops).not.toHaveBeenCalled();
  });

  it("cancels a pending grace timer when the value is removed", () => {
    const drops = vi.fn();
    const { residency, advance } = mkHarnessWith({ onDrop: drops });
    const key = content();

    residency.hold(key)();
    residency.becameResident(key, true);
    expect(residency.stats().timers).toBe(1);

    residency.remove(key);

    expect(residency.stats()).toEqual({
      held: 0,
      inGrace: 0,
      resident: 0,
      timers: 0,
      oldestInGraceMs: 0,
      byComponent: {},
    });
    advance(DEFAULT_RESIDENCY_TTL_MS);
    expect(drops).not.toHaveBeenCalled();
  });

  it("resets every key, hold, overlay hold and timer and makes stale releases no-ops", () => {
    const drops = vi.fn();
    const { residency, advance, fireStale, scheduled } = mkHarnessWith({ onDrop: drops });
    const key = content();
    const other = content("n_2");

    const staleRelease = residency.hold(key);
    residency.takeOverlayHold(key.entityId);
    residency.becameResident(other, true);
    expect(scheduled.length).toBeGreaterThan(0);

    residency.reset();
    expect(residency.stats()).toEqual({
      held: 0,
      inGrace: 0,
      resident: 0,
      timers: 0,
      oldestInGraceMs: 0,
      byComponent: {},
    });

    const freshRelease = residency.hold(key);
    residency.becameResident(key, true);
    expect(residency.holdsOf(key)).toBe(1);
    staleRelease();
    expect(residency.holdsOf(key)).toBe(1);

    fireStale(0);
    expect(drops).not.toHaveBeenCalled();
    expect(residency.stats()).toMatchObject({ held: 1, resident: 1 });

    residency.reset();
    advance(DEFAULT_RESIDENCY_TTL_MS * 10);
    expect(drops).not.toHaveBeenCalled();
    freshRelease();
    expect(drops).not.toHaveBeenCalled();
    expect(residency.stats().resident).toBe(0);
  });

  it("rolls counts up per component, not per key", () => {
    const { residency, advance } = mkHarness();
    const heldTitle = title("n_1");
    const graceTitle = title("n_2");
    const heldContent = content("n_3");

    residency.hold(heldTitle);
    residency.becameResident(heldTitle, true);
    residency.becameResident(graceTitle, true);
    residency.hold(heldContent);
    residency.becameResident(heldContent, true);
    advance(500);

    expect(residency.stats()).toMatchObject({
      held: 2,
      inGrace: 1,
      resident: 3,
      byComponent: {
        "note/title": { held: 1, inGrace: 1, oldestInGraceMs: 500 },
        "note/content": { held: 1, inGrace: 0, oldestInGraceMs: 0 },
      },
    });
  });

  it("reports the age of the longest-in-grace key", () => {
    const { residency, advance } = mkHarness();
    const older = content();
    const newer = title();

    expect(residency.stats().oldestInGraceMs).toBe(0);

    residency.becameResident(older, true);
    advance(1_000);
    residency.becameResident(newer, true);
    expect(residency.stats()).toMatchObject({ held: 0, inGrace: 2, oldestInGraceMs: 1_000 });

    advance(500);
    expect(residency.stats().oldestInGraceMs).toBe(1_500);
    expect(residency.stats().byComponent).toEqual({
      "note/content": { held: 0, inGrace: 1, oldestInGraceMs: 1_500 },
      "note/title": { held: 0, inGrace: 1, oldestInGraceMs: 500 },
    });

    residency.hold(older);
    expect(residency.stats()).toMatchObject({ held: 1, inGrace: 1, oldestInGraceMs: 500 });
  });

  it("keeps 1,000 held values resident with no trim", () => {
    const { residency, advance } = mkHarness();
    const keys = Array.from({ length: 1_000 }, (_, index) => content(`n_${index}`));
    const releases = keys.map((key) => {
      const release = residency.hold(key);
      residency.becameResident(key, true);
      return release;
    });

    expect(residency.stats()).toMatchObject({
      held: 1_000,
      inGrace: 0,
      resident: 1_000,
      timers: 0,
      oldestInGraceMs: 0,
    });
    expect(residency.stats().byComponent).toEqual({
      "note/content": { held: 1_000, inGrace: 0, oldestInGraceMs: 0 },
    });

    advance(DEFAULT_RESIDENCY_TTL_MS * 10);
    expect(residency.stats().resident).toBe(1_000);

    for (const release of releases) release();
    expect(residency.stats()).toMatchObject({
      held: 0,
      inGrace: 1_000,
      resident: 1_000,
      timers: 1_000,
    });

    advance(DEFAULT_RESIDENCY_TTL_MS);
    expect(residency.stats()).toEqual({
      held: 0,
      inGrace: 0,
      resident: 0,
      timers: 0,
      oldestInGraceMs: 0,
      byComponent: {},
    });
  });
});
