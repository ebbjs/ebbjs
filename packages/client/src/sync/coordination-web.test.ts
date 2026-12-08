/**
 * The web's election (#985, ADR 0003 point 4), over a stub lock manager and a
 * stub channel bus.
 *
 * Two instances in one Node process, not a browser: the point is the election's
 * behaviour — exactly one granted, a release promotes the queued reader, a
 * missing mechanism falls back — and every browser API it would use is a stub
 * the test drives by hand.
 */

import { describe, expect, it, vi } from "vitest";

import { createWebStoreCoordination } from "./coordination-web";
import { defaultPlatform, type Platform, type Timers } from "./platform";

/**
 * A `navigator.locks` that stands in for the browser's: one holder per name, a
 * queue of waiters the holder's release promotes, and the lock held for exactly
 * as long as the callback's returned promise is unsettled — which is the rule
 * `release()` is built on, and the one a stub that forgot it would hide.
 */
const stubLocks = () => {
  const held = new Map<string, () => void>();
  const waiters = new Map<string, (() => void)[]>();

  const handOver = (name: string): void => {
    held.delete(name);
    const next = waiters.get(name)?.shift();
    if (next !== undefined) next();
  };

  const take = <T>(name: string, callback: (lock: unknown) => T): T => {
    let holding = true;
    const letGo = (): void => {
      if (!holding) return;
      holding = false;
      handOver(name);
    };
    held.set(name, letGo);
    const value = callback({ name, mode: "exclusive" });
    if (value !== null && typeof value === "object" && "then" in value) {
      const promise = value as PromiseLike<unknown>;
      void promise.then(letGo, letGo);
    } else {
      letGo();
    }
    return value;
  };

  const request = <T>(
    name: string,
    options: { readonly mode: "exclusive"; readonly ifAvailable?: boolean },
    callback: (lock: unknown) => T,
  ): Promise<T> => {
    if (held.has(name)) {
      if (options.ifAvailable === true) return Promise.resolve(callback(null));
      return new Promise<T>((resolve) => {
        const queued = (): void => resolve(take(name, callback));
        waiters.set(name, [...(waiters.get(name) ?? []), queued]);
      });
    }
    return Promise.resolve(take(name, callback));
  };

  return {
    request,
    /** Whether any instance holds the lock right now. */
    held: () => [...held.keys()],
    /** Let the current holder go, as a closed tab's browser would. */
    close: (name: string) => held.get(name)?.(),
  };
};

/** The web factory with `navigator.locks` stubbed to the lock manager above. */
const webCoordination = (locks: ReturnType<typeof stubLocks>, storeKey = "srv|app") => {
  vi.stubGlobal("navigator", { locks: { request: locks.request } });
  try {
    return createWebStoreCoordination({ storeKey, platform: defaultPlatform() });
  } finally {
    vi.unstubAllGlobals();
  }
};

describe("the web election over Web Locks", () => {
  /**
   * `ifAvailable` settles the request whether or not the callback ran, so the
   * two instances are elected by the locks themselves rather than by the order
   * the test awaits them in.
   */
  it("grants exactly one of two instances", async () => {
    const locks = stubLocks();
    const first = webCoordination(locks);
    const second = webCoordination(locks);

    await expect(first.claim()).resolves.toBe(true);
    await expect(second.claim()).resolves.toBe(false);
    expect(first.active()).toBe(true);
    expect(second.active()).toBe(false);
    expect(locks.held()).toEqual(["ebbjs/writer/srv|app"]);
  });

  /** A refused claim takes nothing: the lock stays the writer's. */
  it("leaves no lock behind when a claim is refused", async () => {
    const locks = stubLocks();
    const first = webCoordination(locks);
    const second = webCoordination(locks);
    await first.claim();

    await second.claim();
    expect(locks.held()).toEqual(["ebbjs/writer/srv|app"]);
    await first.claim();
    expect(locks.held()).toEqual(["ebbjs/writer/srv|app"]);
  });

  /**
   * The handover: the browser releases a closed tab's lock, and the reader
   * queued on it is called back — which is the whole of "another instance takes
   * over" (ADR 0003 point 4). Nothing polls and no timer is armed.
   */
  it("promotes the reader when the writer releases, firing its `onChange` with `true`", async () => {
    const locks = stubLocks();
    const writer = webCoordination(locks);
    const reader = webCoordination(locks);
    const promoted: boolean[] = [];
    reader.onChange((active) => promoted.push(active));

    await writer.claim();
    await reader.claim();
    await Promise.resolve();
    expect(promoted).toEqual([false]);
    expect(reader.active()).toBe(false);

    writer.release();
    for (let turn = 0; turn < 10 && !reader.active(); turn += 1) await Promise.resolve();

    expect(reader.active()).toBe(true);
    expect(promoted.at(-1)).toBe(true);
  });

  /**
   * Two clients on one origin pointed at different servers are two stores, so
   * a lock keyed by the origin alone would have them fight for one claim and
   * leave one of them permanently streamless.
   */
  it("keys the lock by store, so two stores on one origin both elect a writer", async () => {
    const locks = stubLocks();
    const one = webCoordination(locks, "srv_a|app");
    const other = webCoordination(locks, "srv_b|app");

    await expect(one.claim()).resolves.toBe(true);
    await expect(other.claim()).resolves.toBe(true);
    expect(locks.held()).toEqual(["ebbjs/writer/srv_a|app", "ebbjs/writer/srv_b|app"]);
  });

  /**
   * Releasing is idempotent, and it gives the store back: the flag falls at
   * once, and the lock is the browser's to hand on as soon as the promise the
   * callback returned settles.
   */
  it("releases idempotently, leaving the store to its peers", async () => {
    const locks = stubLocks();
    const coordination = webCoordination(locks);
    await coordination.claim();

    coordination.release();
    coordination.release();
    expect(coordination.active()).toBe(false);
    await Promise.resolve();
    expect(locks.held()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The BroadcastChannel fallback
// ---------------------------------------------------------------------------

/**
 * One channel bus: every instance on the same name hears every post. A queued
 * bus holds posts until the test delivers them, which is the only way to make
 * two claims that each heard nothing — the case a real channel produces when
 * both tabs claim inside the same delivery window.
 */
const stubBus = (options: { readonly queue?: boolean } = {}) => {
  const ports = new Map<string, Set<(event: { readonly data: unknown }) => void>>();
  const waiting: { name: string; data: unknown }[] = [];
  const deliver = (name: string, data: unknown): void => {
    for (const listener of Array.from(ports.get(name) ?? [])) listener({ data });
  };
  const post = (name: string, data: unknown): void => {
    if (options.queue === true) {
      waiting.push({ name, data });
      return;
    }
    deliver(name, data);
  };
  const channelFor = (name: string) => ({
    postMessage: (message: unknown) => post(name, message),
    addEventListener: (_type: "message", listener: (event: { readonly data: unknown }) => void) => {
      ports.set(name, new Set([...(ports.get(name) ?? []), listener]));
    },
    close: () => {},
  });
  return {
    channelFor,
    flush: (): void => {
      for (let next = waiting.shift(); next !== undefined; next = waiting.shift()) {
        deliver(next.name, next.data);
      }
    },
  };
};

/** Timers the test advances by hand, and the clock they advance with. */
const fakeClock = () => {
  let clock = 0;
  let nextId = 1;
  const pending = new Map<number, { at: number; callback: () => void; repeat: number | null }>();
  const arm = (callback: () => void, delayMs: number, repeat: number | null) => {
    const id = nextId++;
    pending.set(id, { at: clock + delayMs, callback, repeat });
    return id;
  };
  const timers: Timers = {
    setTimeout: (callback, delayMs) => arm(callback, delayMs, null),
    clearTimeout: (handle) => {
      pending.delete(handle as number);
    },
    setInterval: (callback, intervalMs) => arm(callback, intervalMs, intervalMs),
    clearInterval: (handle) => {
      pending.delete(handle as number);
    },
  };
  return {
    platform: { dev: false, timers, now: () => clock, monotonicNow: () => clock },
    advance: (ms: number): void => {
      clock += ms;
      for (const [id, task] of Array.from(pending)) {
        if (task.at > clock) continue;
        if (task.repeat === null) pending.delete(id);
        else task.at = clock + task.repeat;
        task.callback();
      }
    },
    armed: () => pending.size,
  };
};

const channelCoordination = (
  bus: ReturnType<typeof stubBus>,
  clock: ReturnType<typeof fakeClock>,
  platform: Platform = clock.platform,
) => {
  vi.stubGlobal("navigator", undefined);
  vi.stubGlobal(
    "BroadcastChannel",
    class {
      private readonly channel: ReturnType<ReturnType<typeof stubBus>["channelFor"]>;
      constructor(name: string) {
        this.channel = bus.channelFor(name);
      }
      postMessage(message: unknown): void {
        this.channel.postMessage(message);
      }
      addEventListener(
        type: "message",
        listener: (event: { readonly data: unknown }) => void,
      ): void {
        this.channel.addEventListener(type, listener);
      }
      close(): void {}
    },
  );
  try {
    return createWebStoreCoordination({ storeKey: "srv|app", platform });
  } finally {
    vi.unstubAllGlobals();
  }
};

describe("the web election over a broadcast lease", () => {
  /**
   * The fallback exists for the hosts Web Locks does not reach — an old
   * browser, and any origin that is not a secure context. It elects one writer
   * too, by hearing a peer answer inside the settle window.
   */
  it("elects one of two instances when a peer answers", async () => {
    const bus = stubBus();
    const clock = fakeClock();
    const first = channelCoordination(bus, clock);
    const second = channelCoordination(bus, clock);

    const firstClaim = first.claim();
    clock.advance(50);
    await expect(firstClaim).resolves.toBe(true);

    const secondClaim = second.claim();
    clock.advance(50);
    await expect(secondClaim).resolves.toBe(false);
    expect(first.active()).toBe(true);
    expect(second.active()).toBe(false);
    clock.advance(2_500);
  });

  /**
   * Handover without Web Locks is the lease expiring and the waiting reader
   * hearing nothing: the one thing the fallback gives up is that this takes a
   * lease period rather than a browser release.
   */
  it("promotes the reader once the writer's lease expires", async () => {
    const bus = stubBus();
    const clock = fakeClock();
    const writer = channelCoordination(bus, clock);
    const reader = channelCoordination(bus, clock);

    void writer.claim();
    clock.advance(50);
    await expect(writer.claim()).resolves.toBe(true);

    const refused = reader.claim();
    clock.advance(50);
    await expect(refused).resolves.toBe(false);

    // The reader asks again when the lease it heard runs out; the writer stops
    // renewing, as a closed tab's timers do.
    writer.release();
    clock.advance(2_500);
    await expect(reader.claim()).resolves.toBe(true);
    expect(reader.active()).toBe(true);
  });

  /**
   * Two instances that each claimed without hearing a peer are one writer too
   * many. They order themselves by name rather than both standing down, which
   * would leave the store with nobody writing it.
   */
  it("resolves a silent tie in one direction", async () => {
    const bus = stubBus({ queue: true });
    const clock = fakeClock();
    const first = channelCoordination(bus, clock);
    const second = channelCoordination(bus, clock);

    const firstClaim = first.claim();
    const secondClaim = second.claim();
    clock.advance(50);
    await expect(firstClaim).resolves.toBe(true);
    await expect(secondClaim).resolves.toBe(true);

    // Both claims settled before either heartbeat was delivered, so both
    // believe they are the writer. Their names order them, which is why exactly
    // one of the two stands down rather than both.
    bus.flush();
    expect([first.active(), second.active()].filter(Boolean)).toHaveLength(1);
    clock.advance(3_000);
  });

  /** A host with neither mechanism has no peers to elect against. */
  it("falls back to the single-peer constant where there is no mechanism", async () => {
    vi.stubGlobal("navigator", undefined);
    vi.stubGlobal("BroadcastChannel", undefined);
    try {
      const coordination = createWebStoreCoordination({
        storeKey: "srv|app",
        platform: defaultPlatform(),
      });
      await expect(coordination.claim()).resolves.toBe(true);
      expect(coordination.active()).toBe(true);
      coordination.release();
      expect(coordination.active()).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
