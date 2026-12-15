/**
 * Handover through the client (#985).
 *
 * The election is one seam; what it is worth is what the client does with it.
 * These tests drive two instances that share a stub lock manager, and assert
 * the acceptance line: a reader runs no stream, a promotion is the reconnect
 * path with a different reason — same instance, same replica, resume cursor
 * equal to the last published position — and a demotion parks without spending
 * an attempt.
 *
 * No mirror and no feed: #986 builds those. A promotion here is a no-replay
 * handoff of *stream ownership* over the replica the instance already has.
 */

import { decodeSync, makeHlc, type Action } from "@ebbjs/core";
import { createMemoryAdapter } from "@ebbjs/storage/memory";
import { describe, expect, it, vi } from "vitest";

import { createClient } from "./client";
import { createWebStoreCoordination } from "./coordination-web";
import type { Platform, Timers } from "./platform";
import type { LiveStream, LiveStreamFactory, StreamOpenOptions } from "./stream";
import type { SSEEvent } from "./types";
import {
  emptyCatchUpResponse,
  emptyListingResponse,
  isListingRequest,
  jsonResponse,
  localPut,
  waitFor,
} from "./test-utils";

const SERVER_URL = "http://localhost:4000";
const ACTOR_ID = "a_self";
const STORE = "http://localhost:4000|app";

// ---------------------------------------------------------------------------
// The two instances' shared host
// ---------------------------------------------------------------------------

/**
 * The browser's lock manager, as far as the election can tell: one holder per
 * name, and the lock held for exactly as long as the callback's returned
 * promise is unsettled — which is the rule `release()` and a closed tab both
 * rely on.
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
    /** The names currently held, as `navigator.locks.query()` would answer. */
    held: () => [...held.keys()],
  };
};

/** A real-time `Platform`, so a test's `waitFor` and the client share a clock. */
const realTimePlatform = (): Platform => ({
  dev: false,
  timers: {
    setTimeout: (callback, delayMs, options) =>
      setTimeout(callback, delayMs) as unknown as ReturnType<Timers["setTimeout"]> & typeof options,
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    setInterval: (callback, intervalMs) => setInterval(callback, intervalMs),
    clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
  },
  now: () => Date.now(),
  monotonicNow: () => Date.now(),
});

// ---------------------------------------------------------------------------
// The transport
// ---------------------------------------------------------------------------

interface StubStream extends LiveStream {
  push(event: SSEEvent): void;
  readonly closed: boolean;
}

/** A live stream the test pushes into, standing in for a transport. */
const createStubStream = (): StubStream => {
  const queue: SSEEvent[] = [];
  let waiters: ((result: IteratorResult<SSEEvent>) => void)[] = [];
  let ended = false;
  let closed = false;

  const settleWaiters = (): void => {
    const pending = waiters;
    waiters = [];
    for (const resolve of pending) resolve({ value: undefined, done: true });
  };

  const iterator: AsyncIterableIterator<SSEEvent> = {
    next() {
      const queued = queue.shift();
      if (queued !== undefined) return Promise.resolve({ value: queued, done: false });
      if (ended) return Promise.resolve({ value: undefined, done: true });
      return new Promise((resolve) => {
        waiters.push(resolve);
      });
    },
    return() {
      ended = true;
      closed = true;
      settleWaiters();
      return Promise.resolve({ value: undefined, done: true });
    },
    [Symbol.asyncIterator]() {
      return iterator;
    },
  };

  return {
    events: () => iterator,
    close() {
      ended = true;
      closed = true;
      settleWaiters();
    },
    push(event) {
      if (ended) return;
      const resolve = waiters.shift();
      if (resolve === undefined) queue.push(event);
      else resolve({ value: event, done: false });
    },
    get closed() {
      return closed;
    },
  };
};

/** A server whose POSTs the test counts and whose catch-up window it moves. */
const stubServer = () => {
  const streams: StubStream[] = [];
  const opens: StreamOpenOptions[] = [];
  const state: { missed: Action | null; posted: Action[] } = { missed: null, posted: [] };

  const factory: LiveStreamFactory = {
    open(options) {
      opens.push(options);
      const stream = createStubStream();
      streams.push(stream);
      return stream;
    },
  };

  const catchUpUrls: string[] = [];

  const fetchImpl = vi.fn(async (url: string, init: RequestInit = {}) => {
    if (isListingRequest(url)) return emptyListingResponse();
    if (url.includes("/sync/groups/")) {
      catchUpUrls.push(url);
      if (state.missed === null) return emptyCatchUpResponse();
      const missed = state.missed;
      state.missed = null;
      return jsonResponse([missed], {
        "stream-next-offset": String(missed.gsn),
        "stream-up-to-date": "true",
      });
    }
    if (url.includes("/sync/actions")) {
      const body = init.body as Uint8Array;
      state.posted.push(...decodePosted(body));
      return jsonResponse({ rejected: [] });
    }
    return jsonResponse({});
  }) as unknown as typeof fetch;

  return { factory, streams, opens, fetchImpl, state, catchUpUrls };
};

/** The Actions one POST carries, read back through the core's wire decoder. */
const decodePosted = (body: Uint8Array): Action[] =>
  decodeSync<{ actions: Action[] }>(body).actions;

const serverAction = (id: string, gsn: number, title: string): Action => {
  const hlc = makeHlc(1711036800000, gsn);
  return {
    id,
    actor_id: "a_peer",
    hlc,
    gsn,
    updates: [
      {
        id: `u_${id}`,
        subject_id: "todo_1",
        component: "todo/title",
        method: "replace",
        data: { value: title, update_id: `u_${id}`, hlc },
      },
    ],
  };
};

/**
 * Two clients over *one* local store — the premise of the whole decision, and
 * why they share the durable adapter: a reader resumes from a position the
 * writer published into the store they have in common, not from a copy of it.
 */
const twoInstances = async (server: ReturnType<typeof stubServer>) => {
  const locks = stubLocks();
  vi.stubGlobal("navigator", { locks: { request: locks.request } });
  const platform = realTimePlatform();
  const coordinationFor = () => createWebStoreCoordination({ storeKey: STORE, platform });
  const writer = coordinationFor();
  const reader = coordinationFor();
  vi.unstubAllGlobals();

  const storage = createMemoryAdapter();
  const clientFor = (coordination: ReturnType<typeof coordinationFor>) =>
    createClient({
      serverUrl: SERVER_URL,
      actorId: ACTOR_ID,
      storage,
      fetchImpl: server.fetchImpl,
      stream: server.factory,
      platform,
      coordination,
      reconnectInitialMs: 1,
      reconnectMaxMs: 5,
      replicaSaveIntervalMs: 0,
    });

  await expect(writer.claim()).resolves.toBe(true);
  await expect(reader.claim()).resolves.toBe(false);
  return {
    writer: clientFor(writer),
    reader: clientFor(reader),
    writerRole: writer,
    readerRole: reader,
  };
};

const titleOf = async (client: ReturnType<typeof createClient>, id: string) => {
  const entity = await client.readLocalEntity(id);
  return (entity?.data.fields.title as { value?: unknown } | undefined)?.value;
};

describe("A reader runs no stream, and says so where #982 says it", () => {
  /**
   * Trap 1: a streamless instance reports `connecting` and stays there, because
   * feed health is #986's surface and `ConnectionState` is a four-value union
   * `@ebbjs/react` re-exports. This test is what pins that as the current
   * truth rather than an oversight.
   */
  it("never opens a stream, and rests at `connecting`", async () => {
    const server = stubServer();
    const { reader, readerRole } = await twoInstances(server);
    reader.subscribe(["grp_1"], 0, () => {});

    await waitFor(() => reader.state === "connecting");
    // Let the writer's own loop and any timer reach their rest state too.
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(reader.state).toBe("connecting");
    expect(server.opens).toHaveLength(0);
    expect(readerRole.active()).toBe(false);

    reader.close();
  });
});

describe("A promotion is a reconnect with a different reason", () => {
  /**
   * The acceptance line. The promoted instance keeps its replica and its
   * subscription, and the stream it opens resumes from the position the last
   * write published — not from zero, which is what a baseline or a log replay
   * would show.
   */
  it("opens the same instance's stream from the last published position, replica untouched", async () => {
    const server = stubServer();
    const { writer, reader, writerRole, readerRole } = await twoInstances(server);

    // The writer is live and has applied one Action, which advances the
    // per-group cursor the promotion must resume from.
    writer.subscribe(["grp_1"], 0, () => {});
    await waitFor(() => server.streams.length === 1);
    server.streams[0].push({ type: "data", action: serverAction("act_seen", 7, "Seen") });
    await waitFor(async () => (await titleOf(writer, "todo_1")) === "Seen");
    expect(server.opens[0].cursor).toBe(0);
    const published = 7;

    // The reader subscribes while it is not the writer: no stream of its own.
    // What it reads is the **local store** — `readLocalEntity` is
    // `storage.entities`, the durable thing both instances point at — where the
    // writer published the row. Its own *replica* was never fed: the writer's
    // live Action reached the store and the reader's replica only through the
    // shared log its hydration applies, and the promotion does not replay one into
    // the other. Feeding the replica from the writer is #986.
    reader.subscribe(["grp_1"], 0, () => {});
    await waitFor(() => reader.state === "connecting");
    expect(server.opens).toHaveLength(1);
    expect(await titleOf(reader, "todo_1")).toBe("Seen");
    const revisionBefore = reader.replica.revision;

    const catchUpsBeforePromotion = server.catchUpUrls.length;
    writerRole.release();
    await waitFor(() => server.opens.length === 2);
    await waitFor(() => reader.state === "live");

    // The stream the reader opened resumes where the writer stopped. A replay
    // or a re-hydration would ask for the window from zero instead.
    const promoted = server.opens[1];
    expect(promoted.cursor).toBe(published);
    expect(promoted.groupIds).toEqual(["grp_1"]);
    const duringPromotion = server.catchUpUrls.slice(catchUpsBeforePromotion);
    expect(duringPromotion.filter((url) => url.includes("offset=0"))).toEqual([]);
    expect(duringPromotion.at(-1)).toContain(`offset=${published}`);
    // The replica it had is the base it promoted on: nothing replaced it. A
    // replay would show up here — `replica.load` advances the revision by one
    // even for an identical record, and a tail re-ingest advances it per entry,
    // so either would move `revision` off the value it had before the promotion
    // and leave a journal entry behind.
    expect(reader.replica.revision).toBe(revisionBefore);
    expect(reader.replica.changesSince(revisionBefore)).toEqual([]);
    expect(await titleOf(reader, "todo_1")).toBe("Seen");
    expect(readerRole.active()).toBe(true);

    reader.close();
    writer.close();
  });

  /**
   * The demoted writer parks rather than failing: one stream closed, no
   * reconnect attempt spent, no timer armed, and the gate held until it writes
   * again. A backoff here would burn the attempt budget on an election the
   * instance lost legitimately.
   */
  it("parks the demoted writer without spending a reconnect attempt", async () => {
    const server = stubServer();
    const { writer, reader, writerRole } = await twoInstances(server);
    const warnings: string[] = [];
    vi.spyOn(console, "warn").mockImplementation((message: string) => {
      warnings.push(String(message));
    });

    writer.subscribe(["grp_1"], 0, () => {});
    await waitFor(() => writer.state === "live");
    reader.subscribe(["grp_1"], 0, () => {});
    await waitFor(() => reader.state === "connecting");

    writerRole.release();
    await waitFor(() => writer.state === "reconnecting");
    await new Promise((resolve) => setTimeout(resolve, 50));

    // One stream closed and one opened: the reader's promotion, not a retry.
    expect(server.streams).toHaveLength(2);
    expect(server.streams[0].closed).toBe(true);
    expect(warnings.filter((message) => message.includes("attempt"))).toEqual([]);
    expect(writer.flushScheduler.ready).toBe(false);

    reader.close();
    writer.close();
    vi.restoreAllMocks();
  });
});

describe("A writer that parks on a suspend and wakes a reader", () => {
  /**
   * The intersection of #983 and #985: the app goes away while this instance is
   * the writer, and the election moves on in the meantime. The wake must not
   * reopen a stream the new writer owns.
   */
  it("does not open a stream when the app wakes after the election moved on", async () => {
    const server = stubServer();
    const locks = stubLocks();
    vi.stubGlobal("navigator", { locks: { request: locks.request } });
    const platform = realTimePlatform();
    const coordination = createWebStoreCoordination({ storeKey: STORE, platform });
    const peer = createWebStoreCoordination({ storeKey: STORE, platform });
    vi.unstubAllGlobals();

    const listeners = new Set<(event: "suspend" | "resume") => void>();
    const lifecycle = {
      subscribe(listener: (event: "suspend" | "resume") => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    const client = createClient({
      serverUrl: SERVER_URL,
      actorId: ACTOR_ID,
      storage: createMemoryAdapter(),
      fetchImpl: server.fetchImpl,
      stream: server.factory,
      platform,
      coordination,
      lifecycle,
      reconnectInitialMs: 1,
      reconnectMaxMs: 5,
      replicaSaveIntervalMs: 0,
    });

    await expect(coordination.claim()).resolves.toBe(true);
    client.subscribe(["grp_1"], 0, () => {});
    await waitFor(() => client.state === "live");
    expect(server.opens).toHaveLength(1);

    for (const listener of listeners) listener("suspend");
    await waitFor(() => server.streams[0].closed);

    // The peer takes the store while the app is away.
    await expect(peer.claim()).resolves.toBe(false);
    coordination.release();
    await waitFor(() => peer.active());
    expect(coordination.active()).toBe(false);

    for (const listener of listeners) listener("resume");
    await new Promise((resolve) => setTimeout(resolve, 100));

    // The wake ran the reconnect path and its factory answered `null`: no
    // second stream, and nothing to close.
    expect(server.opens).toHaveLength(1);
    expect(client.state).toBe("connecting");

    client.close();
  });
});

describe("A client with the default coordination", () => {
  /** The default is the constant, so nothing about the stream changes. */
  it("opens exactly the stream it always did", async () => {
    const server = stubServer();
    const client = createClient({
      serverUrl: SERVER_URL,
      actorId: ACTOR_ID,
      storage: createMemoryAdapter(),
      fetchImpl: server.fetchImpl,
      stream: server.factory,
      reconnectInitialMs: 1,
      reconnectMaxMs: 5,
      replicaSaveIntervalMs: 0,
    });

    client.subscribe(["grp_1"], 0, () => {});
    await waitFor(() => client.state === "live");
    expect(server.opens).toHaveLength(1);

    await client.write([localPut("act_default", ACTOR_ID)]);
    await waitFor(() => server.state.posted.length === 1);
    expect(server.state.posted.map((action) => action.id)).toEqual(["act_default"]);

    client.close();
  });
});

describe("A client claims the store for itself", () => {
  /**
   * The acceptance line for a real host: an app hands the client the web
   * election and nothing else. Claiming is `subscribe()`'s work, because that is
   * where a client declares it wants a live feed — so nothing in the app has to
   * know the election exists, and the tab that wins is the tab that syncs.
   */
  it("opens a stream over a free lock without the app claiming by hand", async () => {
    const server = stubServer();
    const locks = stubLocks();
    vi.stubGlobal("navigator", { locks: { request: locks.request } });
    const platform = realTimePlatform();
    const coordination = createWebStoreCoordination({ storeKey: STORE, platform });
    vi.unstubAllGlobals();
    const client = createClient({
      serverUrl: SERVER_URL,
      actorId: ACTOR_ID,
      storage: createMemoryAdapter(),
      fetchImpl: server.fetchImpl,
      stream: server.factory,
      platform,
      coordination,
      reconnectInitialMs: 1,
      reconnectMaxMs: 5,
      replicaSaveIntervalMs: 0,
    });

    // Nothing has asked for the store yet: the election starts inactive.
    expect(coordination.active()).toBe(false);

    client.subscribe(["grp_1"], 0, () => {});
    await waitFor(() => client.state === "live");

    expect(coordination.active()).toBe(true);
    expect(server.opens).toHaveLength(1);
    expect(locks.held()).toEqual([`ebbjs/writer/${STORE}`]);

    client.close();
  });

  /**
   * Two tabs of one origin, one local store. Both ask on `subscribe()`; exactly
   * one is granted, so exactly one opens a stream and the other waits as a
   * reader — no hand-claiming anywhere in the test, because none is in an app.
   */
  it("elects one of two clients so only one runs a stream", async () => {
    const server = stubServer();
    const locks = stubLocks();
    vi.stubGlobal("navigator", { locks: { request: locks.request } });
    const platform = realTimePlatform();
    const coordinationFor = () => createWebStoreCoordination({ storeKey: STORE, platform });
    const first = coordinationFor();
    const second = coordinationFor();
    vi.unstubAllGlobals();
    const storage = createMemoryAdapter();
    const clientFor = (coordination: ReturnType<typeof coordinationFor>) =>
      createClient({
        serverUrl: SERVER_URL,
        actorId: ACTOR_ID,
        storage,
        fetchImpl: server.fetchImpl,
        stream: server.factory,
        platform,
        coordination,
        reconnectInitialMs: 1,
        reconnectMaxMs: 5,
        replicaSaveIntervalMs: 0,
      });
    const one = clientFor(first);
    const two = clientFor(second);

    one.subscribe(["grp_1"], 0, () => {});
    two.subscribe(["grp_1"], 0, () => {});
    await waitFor(() => server.opens.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 50));

    const states = [one.state, two.state];
    expect(states.filter((state) => state === "live")).toHaveLength(1);
    expect(states.filter((state) => state === "connecting")).toHaveLength(1);
    expect(server.opens).toHaveLength(1);
    expect([first.active(), second.active()].filter(Boolean)).toHaveLength(1);

    one.close();
    two.close();
  });
});

describe("A reader holds its wire until a promotion", () => {
  /**
   * A born reader — never the writer, so never told it was demoted — reaches the
   * same checkpoint a demoted one does. It stays `connecting`, opens nothing,
   * runs no rebase (the store it would sweep and seed is the writer's), and
   * leaves the flush gate closed: an open gate with no loop is a reader that
   * would post to `/sync/actions` on its next write.
   */
  it("never goes live, and keeps its flush gate closed", async () => {
    const server = stubServer();
    const locks = stubLocks();
    vi.stubGlobal("navigator", { locks: { request: locks.request } });
    const platform = realTimePlatform();
    const peer = createWebStoreCoordination({ storeKey: STORE, platform });
    const coordination = createWebStoreCoordination({ storeKey: STORE, platform });
    vi.unstubAllGlobals();
    await expect(peer.claim()).resolves.toBe(true);

    const client = createClient({
      serverUrl: SERVER_URL,
      actorId: ACTOR_ID,
      storage: createMemoryAdapter(),
      fetchImpl: server.fetchImpl,
      stream: server.factory,
      platform,
      coordination,
      reconnectInitialMs: 1,
      reconnectMaxMs: 5,
      replicaSaveIntervalMs: 0,
    });
    const backfill = vi.spyOn(client, "backfill");

    client.subscribe(["grp_1"], 0, () => {});
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(client.state).toBe("connecting");
    expect(server.opens).toHaveLength(0);
    expect(client.flushScheduler.ready).toBe(false);
    expect(server.catchUpUrls).toHaveLength(0);
    expect(backfill).not.toHaveBeenCalled();

    client.close();
    vi.restoreAllMocks();
  });

  /**
   * A reader that unsubscribes is still not the writer: ending the session must
   * not hand it an open gate to post through. The entry it writes stays durable
   * and pending, and a promotion is what flushes it — #986 is what routes a
   * reader's writes to the writer.
   */
  it("does not open the gate for a reader that unsubscribes", async () => {
    const server = stubServer();
    const locks = stubLocks();
    vi.stubGlobal("navigator", { locks: { request: locks.request } });
    const platform = realTimePlatform();
    const peer = createWebStoreCoordination({ storeKey: STORE, platform });
    const coordination = createWebStoreCoordination({ storeKey: STORE, platform });
    vi.unstubAllGlobals();
    await expect(peer.claim()).resolves.toBe(true);

    const client = createClient({
      serverUrl: SERVER_URL,
      actorId: ACTOR_ID,
      storage: createMemoryAdapter(),
      fetchImpl: server.fetchImpl,
      stream: server.factory,
      platform,
      coordination,
      reconnectInitialMs: 1,
      reconnectMaxMs: 5,
      replicaSaveIntervalMs: 0,
    });
    const unsubscribe = client.subscribe(["grp_1"], 0, () => {});
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(client.flushScheduler.ready).toBe(false);

    unsubscribe();
    expect(client.flushScheduler.ready).toBe(false);

    // The write is accepted locally and left pending; it does not reach the
    // writer's wire.
    await expect(client.write([localPut("act_reader", ACTOR_ID)])).rejects.toThrow(
      /held until the catch-up checkpoint/,
    );
    expect(server.state.posted).toHaveLength(0);

    client.close();
  });

  /**
   * A writer demoted while its catch-up is in flight is a reader before it
   * reaches the readiness checkpoint: it must not run the reader-less backfill
   * and must not release the gate it no longer has a loop to flush from.
   */
  it("does not backfill or release the gate for a writer demoted mid-catch-up", async () => {
    const server = stubServer();
    const locks = stubLocks();
    vi.stubGlobal("navigator", { locks: { request: locks.request } });
    const platform = realTimePlatform();
    const writerRole = createWebStoreCoordination({ storeKey: STORE, platform });
    const readerRole = createWebStoreCoordination({ storeKey: STORE, platform });
    vi.unstubAllGlobals();
    await expect(writerRole.claim()).resolves.toBe(true);
    await expect(readerRole.claim()).resolves.toBe(false);

    // The catch-up the writer's rebase phase is waiting on, held until the test
    // demotes it.
    let answerCatchUp: () => void = () => {};
    const catchUpOpen = new Promise<void>((resolve) => {
      answerCatchUp = resolve;
    });
    const catchUps: string[] = [];
    const fetchImpl = (async (url: string, init: RequestInit = {}) => {
      if (url.includes("/sync/groups/")) {
        catchUps.push(url);
        await catchUpOpen;
        return emptyCatchUpResponse();
      }
      return server.fetchImpl(url, init);
    }) as unknown as typeof fetch;

    const writer = createClient({
      serverUrl: SERVER_URL,
      actorId: ACTOR_ID,
      storage: createMemoryAdapter(),
      fetchImpl,
      stream: server.factory,
      platform,
      coordination: writerRole,
      reconnectInitialMs: 1,
      reconnectMaxMs: 5,
      replicaSaveIntervalMs: 0,
    });
    const backfill = vi.spyOn(writer, "backfill");

    writer.subscribe(["grp_1"], 0, () => {});
    await waitFor(() => catchUps.length === 1);
    writerRole.release();
    await waitFor(() => writer.state === "reconnecting");

    answerCatchUp();
    await new Promise((resolve) => setTimeout(resolve, 100));

    // The read-only half the demoted writer did not run, and the gate it did not
    // open: both belong to the tab that holds the store now.
    expect(backfill).not.toHaveBeenCalled();
    expect(writer.flushScheduler.ready).toBe(false);
    expect(server.opens).toHaveLength(0);

    writer.close();
    vi.restoreAllMocks();
  });
});
