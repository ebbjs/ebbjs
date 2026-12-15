/**
 * The platform seam (#984): the dev flag, the clocks, and the timers.
 *
 * The dev gate lives here now, so its guarantees are pinned here: a production
 * build folds it away, a browser bundle with no `process` reads as production,
 * and a host with a partial `process` shim neither throws nor loses the
 * diagnostic. The core path — `sync/**` and `presence/**` — must read
 * `process.env` nowhere else, and must run with plain injected timers and no
 * host globals at all.
 */

import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { makeHlc, componentName, type Entity } from "@ebbjs/core";
import { createMemoryAdapter } from "@ebbjs/storage/memory";
import { createReplica, type Replica } from "@ebbjs/storage/replica";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createClient } from "../client";
import { callApplyAction, rowComponents } from "../test-utils";
import { defaultPlatform, type Platform, type Timers } from "../platform";
import { createSubscriptionRegistry } from "../subscriptions";

const HORIZON_MS = 5 * 60_000;
const COMPONENT = "document/title";

const leaf = (value: string) => ({ value, update_id: "u_1", hlc: makeHlc(1) });

const documentRow = (): Entity => ({
  id: "doc_1",
  model: "document",
  data: { fields: { title: leaf("doc_1 title") } },
  exists: true,
  created_hlc: makeHlc(1),
  updated_hlc: makeHlc(1),
  deleted_hlc: null,
  last_gsn: 1,
});

/** A registry over one resident row, so a row subscription holds a claim. */
const watchedRow = async (options: {
  dev: boolean;
}): Promise<{ replica: Replica; warn: ReturnType<typeof vi.fn> }> => {
  const replica = createReplica({
    readComponent: async (id) => (id === "doc_1" ? documentRow() : null),
  });
  replica.ingest(
    { id: "a_seed", actor_id: "actor_1", hlc: makeHlc(1), gsn: 1, updates: [] },
    [
      {
        id: "u_seed_create",
        subject_id: "doc_1",
        model: "document",
        method: "create",
        hlc: makeHlc(1),
        data: null,
      },
      {
        id: "u_seed_title",
        subject_id: "doc_1",
        component: componentName("document", "title"),
        method: "replace",
        data: leaf("doc_1 title"),
      },
    ],
    1,
  );
  await replica.read("doc_1", [COMPONENT]);
  const warn = vi.fn();
  const subscriptions = createSubscriptionRegistry(replica, {
    dev: options.dev,
    watchdog: { warn },
  });
  subscriptions.open({ kind: "row", row: "doc_1" });
  return { replica, warn };
};

/**
 * The gate's body exactly as the source writes it, for the shape and shim tests.
 * Vitest's define rewrites `process.env.NODE_ENV` inside the module's own copy,
 * so the shim cases evaluate the expression as written instead.
 */
const gateSource = (): string => {
  const source = readFileSync(new URL("../platform.ts", import.meta.url), "utf8");
  return (/const devHost = \(\): boolean =>([^;]*);/.exec(source)?.[1] ?? "").trim();
};

const readGate = (): ((proc: unknown) => boolean) =>
  new Function("process", `return ${gateSource()};`) as (proc: unknown) => boolean;

/**
 * Every shipped source file in the client, relative to `src/`. Tests are not
 * shipped and the benchmark drives a host directly, so neither is scanned.
 */
const sourceFiles = (): readonly { path: string; text: string }[] => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const files: { path: string; text: string }[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "__tests__" && entry.name !== "benchmark") walk(path);
        continue;
      }
      if (!entry.name.endsWith(".ts")) continue;
      if (/\.test(-d)?\.ts$/.test(entry.name) || entry.name === "test-utils.ts") continue;
      files.push({ path: path.slice(root.length), text: readFileSync(path, "utf8") });
    }
  };
  walk(root);
  return files;
};

/** Just the core path: the registry, the scheduler, the status and presence. */
const coreSourceFiles = (): readonly { path: string; text: string }[] =>
  sourceFiles().filter((file) => /^(sync|presence)\//.test(file.path));

describe("platform: the dev gate", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /**
   * Foldability is a property of the source form, so it is pinned at the source.
   * A bundler substitutes `process.env.NODE_ENV` only as that exact member
   * expression and never folds `typeof process`, so the absent-`process` case
   * has to come first and answer `false`: the whole expression then folds to
   * `false` (esbuild emits `!1`). Written as an `||` alternative it keeps
   * `typeof process > "u"` in the bundle, which resolves to `true` there.
   *
   * The optional chain on `env` does not survive the fold either: the defined
   * member expression is still matched inside it, so the bundled gate is the
   * same `() => !1` while a bare `process` shim reads without throwing.
   */
  it("writes the gate in the shape a production bundle folds away", () => {
    expect(gateSource().replace(/\s+/g, " ")).toBe(
      'typeof process === "undefined" ? false : process.env?.NODE_ENV !== "production"',
    );
  });

  /**
   * A host can also have a `process` that is not whole: some bundlers and test
   * harnesses define a bare `process = {}`. The gate decides whether the lease
   * watchdog is armed at all, so a diagnostics flag that throws would crash the
   * client at construction. No `env` reads as no flag, and no flag reads as
   * development.
   */
  it("reads a bare `process` shim with no `env` as a development host", () => {
    const gate = readGate();

    expect(() => gate({})).not.toThrow();
    expect(gate({})).toBe(true);
    expect(gate(undefined)).toBe(false);
    expect(gate({ env: {} })).toBe(true);
    expect(gate({ env: { NODE_ENV: "production" } })).toBe(false);
  });

  /**
   * The flag is a parameter, not a probe: a host that says it is in production
   * arms nothing even where the ambient `NODE_ENV` says otherwise, and one that
   * says it is in development is told even in a production build. What a host
   * decides `dev` from is its own business (#988).
   */
  it("follows the injected flag rather than the host's own environment", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const quiet = await watchedRow({ dev: false });
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(HORIZON_MS * 2);
    expect(quiet.warn).not.toHaveBeenCalled();

    const told = await watchedRow({ dev: true });
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(HORIZON_MS + 1);
    expect(told.warn).toHaveBeenCalledTimes(1);
  });

  /** The real host's answer, read through `defaultPlatform()` itself. */
  it("reads the host's build as `dev`", () => {
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      expect(defaultPlatform().dev).toBe(false);
    } finally {
      process.env.NODE_ENV = previous;
    }
  });

  /** A shipped browser bundle carries no `process` at all — and no watchdog. */
  it("is inert where there is no `process` to read, as in a browser bundle", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("process", undefined);

    const platform = defaultPlatform();
    expect(platform.dev).toBe(false);

    const { warn } = await watchedRow({ dev: platform.dev });
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(HORIZON_MS * 2);
    expect(warn).not.toHaveBeenCalled();
  });

  it("is inert in a production build, so no timer is armed and nothing is said", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      const platform = defaultPlatform();
      expect(platform.dev).toBe(false);

      const { warn } = await watchedRow({ dev: platform.dev });
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(HORIZON_MS * 2);
      expect(warn).not.toHaveBeenCalled();
      expect(console.warn).not.toHaveBeenCalled();
    } finally {
      process.env.NODE_ENV = previous;
    }
  });

  /** A shim whose `env` exists but carries no flag is a development host. */
  it("stays armed for a `process` whose `env` has no flag", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("process", { env: {} });

    expect(defaultPlatform().dev).toBe(true);
    const { warn } = await watchedRow({ dev: defaultPlatform().dev });
    expect(vi.getTimerCount()).toBe(1);

    vi.advanceTimersByTime(HORIZON_MS + 1);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe("platform: the web and Node default", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("reads the wall clock with `Date.now`", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
    expect(defaultPlatform().now()).toBe(1_700_000_000_000);
  });

  /**
   * The clock is read per call, not captured at construction: the watchdog's
   * quiet period is measured against whatever clock the host has installed
   * when it fires, and a platform built before `useFakeTimers` must still see
   * the fake clock. `now: Date.now` would freeze it at the real one.
   */
  it("reads a clock installed after the platform was built", () => {
    const early = defaultPlatform();
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
    expect(early.now()).toBe(1_700_000_000_000);
  });

  it("measures durations on `performance.now` when the host has it", () => {
    const platform = defaultPlatform();
    vi.stubGlobal("performance", { now: () => 42.5 });
    try {
      expect(defaultPlatform().monotonicNow()).toBe(42.5);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(platform.monotonicNow()).toBeGreaterThanOrEqual(0);
  });

  it("falls back to the wall clock where there is no `performance`", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
    vi.stubGlobal("performance", undefined);
    try {
      expect(defaultPlatform().monotonicNow()).toBe(1_700_000_000_000);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  /**
   * The default timers carry the unref, so no call site has to know about Node
   * and no pending diagnostic or retention timer can hold an idle process open.
   * The one exception is a `keepAlive` timer — the reconnect wait — which must
   * hold the host open, because the client has nothing else to do while it
   * waits to resume a live subscription.
   */
  it("unrefs a background timeout and interval and refs a `keepAlive` one", () => {
    const timers: Timers = defaultPlatform().timers;
    const timeout = timers.setTimeout(() => {}, 60_000) as { hasRef(): boolean };
    const interval = timers.setInterval(() => {}, 60_000) as { hasRef(): boolean };
    const kept = timers.setTimeout(() => {}, 60_000, { keepAlive: true }) as {
      hasRef(): boolean;
    };
    try {
      expect(timeout.hasRef()).toBe(false);
      expect(interval.hasRef()).toBe(false);
      expect(kept.hasRef()).toBe(true);
    } finally {
      timers.clearTimeout(timeout);
      timers.clearInterval(interval);
      timers.clearTimeout(kept);
    }
  });

  /**
   * `hasRef` is the mechanism; this is the effect. A Node process whose only
   * outstanding work is a background timer exits before it fires, which is what
   * makes an unref'd reconnect wait a bug — the client would never retry.
   */
  it("keeps a Node process alive while a `keepAlive` timer is armed", () => {
    const platformPath = fileURLToPath(new URL("../platform.ts", import.meta.url));
    const tsx = fileURLToPath(new URL("../../../node_modules/.bin/tsx", import.meta.url));
    const script = [
      `import { defaultPlatform } from ${JSON.stringify(platformPath)};`,
      `defaultPlatform().timers.setTimeout(() => console.log("fired"), 200, { keepAlive: true });`,
      `console.log("armed");`,
    ].join("\n");

    const child = spawnSync(tsx, ["--eval", script], { encoding: "utf8", timeout: 20_000 });

    expect(child.stdout).toContain("armed");
    expect(child.stdout).toContain("fired");
    expect(child.status).toBe(0);
  });
});

describe("platform: what the core may read", () => {
  /** The done-when: `platform.ts` is the one place the client reads the host. */
  it("reads `process.env` in `platform.ts` and nowhere else in the client", () => {
    const offenders = sourceFiles()
      .filter((file) => !file.path.endsWith("platform.ts"))
      .filter((file) => /process\.env|typeof process/.test(file.text))
      .map((file) => file.path);
    expect(offenders).toEqual([]);
  });

  /**
   * The other half of the same answer: a host clock still has an explicit
   * default (`opts.now ?? Date.now`, as in the lease table), but no core module
   * reaches for a host timer, because a timer's handle type and its `unref` are
   * exactly what a non-Node host does not share.
   */
  it("arms no timer of its own on the core path", () => {
    const offenders = coreSourceFiles()
      .filter((file) => !file.path.endsWith("platform.ts"))
      .filter((file) => /(?<![.\w])(set|clear)(Timeout|Interval)\(/.test(file.text))
      .map((file) => file.path);
    expect(offenders).toEqual([]);
  });
});

describe("platform: a client built on an injected platform", () => {
  /**
   * A host with no browser: no `window`, no `document`, no `navigator`, and
   * timers the test drives by hand. Nothing in the client's construction or
   * read path may reach past the injected `Platform`.
   */
  const fakeTimers = () => {
    let clock = 0;
    let nextId = 1;
    const pending = new Map<number, { at: number; callback: () => void }>();
    const intervals = new Set<number>();
    const timers: Timers = {
      setTimeout: (callback, delayMs) => {
        const id = nextId++;
        pending.set(id, { at: clock + delayMs, callback });
        return id;
      },
      clearTimeout: (handle) => {
        pending.delete(handle as number);
        intervals.delete(handle as number);
      },
      setInterval: (callback, intervalMs) => {
        const id = nextId++;
        intervals.add(id);
        pending.set(id, { at: clock + intervalMs, callback });
        return id;
      },
      clearInterval: (handle) => {
        pending.delete(handle as number);
        intervals.delete(handle as number);
      },
    };
    return {
      timers,
      advance: (ms: number): void => {
        clock += ms;
        // A callback may arm another timer; this pass hands out only what was
        // pending when it started, so nothing armed during it extends it.
        for (const [id, task] of Array.from(pending)) {
          if (task.at > clock) continue;
          pending.delete(id);
          task.callback();
        }
      },
      armed: () =>
        [...pending.entries()].map(([id, task]) => ({ interval: intervals.has(id), ...task })),
    };
  };

  it("constructs and reads with no host globals and `dev: false`", async () => {
    vi.stubGlobal("window", undefined);
    vi.stubGlobal("document", undefined);
    vi.stubGlobal("navigator", undefined);
    try {
      const fake = fakeTimers();
      const platform: Platform = {
        dev: false,
        timers: fake.timers,
        now: () => 0,
        monotonicNow: () => 0,
      };
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const client = createClient({
        serverUrl: "http://localhost:0",
        actorId: "actor_1",
        storage: createMemoryAdapter(),
        fetchImpl: async () => new Response("{}"),
        platform,
      });

      await client.hydrateReplica();
      const off = client.subscriptions.open({ kind: "row", row: "doc_1" }).release;

      // No watchdog: `dev` is the gate, and this host says it is not one.
      expect(fake.armed().some((task) => task.interval)).toBe(false);
      fake.advance(HORIZON_MS * 2);
      expect(warn).not.toHaveBeenCalled();
      off();
      client.close();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  /**
   * The replica load reports elapsed time from the platform's duration clock,
   * not `performance.now`, so a host that has no `performance` still reports it.
   */
  it("times replica hydration on the injected monotonic clock", async () => {
    vi.stubGlobal("performance", undefined);
    try {
      const fake = fakeTimers();
      let elapsed = 0;
      const client = createClient({
        serverUrl: "http://localhost:0",
        actorId: "actor_1",
        storage: createMemoryAdapter(),
        fetchImpl: async () => new Response("{}"),
        platform: {
          dev: false,
          timers: fake.timers,
          now: () => 0,
          monotonicNow: () => {
            elapsed += 25;
            return elapsed;
          },
        },
      });

      await client.hydrateReplica();
      expect(client.replicaLoad?.durationMs).toBe(25);
      client.close();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  /** The client's own timers are the injected ones, not the host's globals. */
  it("arms the replica-save interval on the injected timers", async () => {
    const fake = fakeTimers();
    const client = createClient({
      serverUrl: "http://localhost:0",
      actorId: "actor_1",
      storage: createMemoryAdapter(),
      fetchImpl: async () => new Response("{}"),
      platform: { dev: false, timers: fake.timers, now: () => 0, monotonicNow: () => 0 },
    });

    await callApplyAction(
      client,
      {
        id: "a_1",
        actor_id: "actor_1",
        hlc: makeHlc(1),
        gsn: 1,
        updates: rowComponents("todo", { title: "Ship" }).map(([component, value]) => ({
          id: `u_1_${component}`,
          subject_id: "todo_1",
          component,
          method: "replace" as const,
          data: { value, update_id: "u_1", hlc: makeHlc(1) },
        })),
      },
      "grp_1",
    );

    expect(fake.armed()).toHaveLength(1);
    expect(fake.armed()[0]).toMatchObject({ at: 5_000 });
    client.close();
    expect(fake.armed()).toHaveLength(0);
  });

  /**
   * The replica's residency timers are the largest timer population on the core
   * path — one per released component value — so they have to come from the same
   * host answer as everything else. A host that cannot arm a Node timer would
   * otherwise reach a global from inside the replica on its first release.
   *
   * The eviction rules themselves (ADR 0007's shape rule, store-owned values)
   * are the storage package's to test; this pins only that the *timer* is the
   * injected one, which is the seam this slice adds.
   */
  it("expires a released removable component through the injected timers", async () => {
    const fake = fakeTimers();
    const platform: Platform = {
      dev: false,
      timers: fake.timers,
      now: () => 0,
      monotonicNow: () => 0,
    };
    const MAP_COMPONENT = "document/content";
    const mapRow = (): Entity => ({
      id: "doc_1",
      model: "document",
      data: { fields: { content: { map: { text: leaf("doc_1 content") } } } },
      exists: true,
      created_hlc: makeHlc(1),
      updated_hlc: makeHlc(1),
      deleted_hlc: null,
      last_gsn: 1,
    });
    const replica = createReplica({
      timers: platform.timers,
      now: platform.now,
      readComponent: async (id) => (id === "doc_1" ? mapRow() : null),
    });

    replica.ingest(
      { id: "a_seed", actor_id: "actor_1", hlc: makeHlc(1), gsn: 1, updates: [] },
      [
        {
          id: "u_seed_create",
          subject_id: "doc_1",
          model: "document",
          method: "create",
          hlc: makeHlc(1),
          data: null,
        },
        {
          id: "u_seed_content",
          subject_id: "doc_1",
          component: MAP_COMPONENT,
          method: "merge",
          data: { map: { text: leaf("doc_1 content") } },
        },
      ],
      1,
    );

    // The applied map value enters grace directly on the injected seam.
    expect(fake.armed()).toHaveLength(1);
    expect(fake.armed()[0].at).toBe(60_000);
    expect(replica.stats().residency).toMatchObject({ held: 0, inGrace: 1, timers: 1 });

    const release = await replica.hold("doc_1", [MAP_COMPONENT]);
    // Held: nothing is armed, because an expired value is never a held one.
    expect(fake.armed()).toHaveLength(0);

    release();
    // The grace period is the injected timers', not the host's global. This is
    // the assertion the gap left open: before the seam, the residency module
    // armed a host `setTimeout` here and no caller could observe or replace it.
    expect(fake.armed()).toHaveLength(1);
    expect(fake.armed()[0].at).toBe(60_000);
    expect(replica.stats().residency).toMatchObject({ held: 0, inGrace: 1, timers: 1 });

    // `load` replaces the residency state and cancels pending timers; the
    // replacement has to take the same seam: a load that quietly reverted to
    // the host's timers would leave the largest population of them outside the
    // host's answer for the rest of the session.
    replica.load(replica.toRecord());
    expect(fake.armed()).toHaveLength(0);
    await replica.read("doc_1", [MAP_COMPONENT]);
    expect(fake.armed()).toHaveLength(1);
    expect(fake.armed()[0].at).toBe(60_000);
    const afterLoad = await replica.hold("doc_1", [MAP_COMPONENT]);
    expect(fake.armed()).toHaveLength(0);
    afterLoad();
    // One more grace period, after the reset, on the same seam.
    expect(fake.armed()).toHaveLength(1);
    expect(fake.armed()[0].at).toBe(60_000);
  });

  /**
   * The client is what actually hands the platform down, so the wiring itself
   * needs a test: a replica built inside a client must arm the client's timers,
   * not the storage package's defaults.
   */
  it("hands the client's platform to its replica", async () => {
    const fake = fakeTimers();
    const client = createClient({
      serverUrl: "http://localhost:0",
      actorId: "actor_1",
      storage: createMemoryAdapter(),
      fetchImpl: async () => new Response("{}"),
      platform: { dev: false, timers: fake.timers, now: () => 0, monotonicNow: () => 0 },
    });

    await callApplyAction(
      client,
      {
        id: "a_1",
        actor_id: "actor_1",
        hlc: makeHlc(1),
        gsn: 1,
        updates: [
          {
            id: "u_1",
            subject_id: "todo_1",
            component: componentName("todo", "body"),
            method: "merge",
            data: { map: { text: { value: "Ship", update_id: "u_1", hlc: makeHlc(1) } } },
          },
        ],
      },
      "grp_1",
    );

    // The replica the client built expires through the client's timers.
    const release = await client.replica.hold("todo_1", [componentName("todo", "body")]);
    release();
    expect(fake.armed().some((task) => task.at === 60_000 && !task.interval)).toBe(true);
    client.close();
  });
});
