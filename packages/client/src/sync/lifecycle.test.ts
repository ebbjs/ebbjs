/**
 * The app lifecycle interface (#983).
 *
 * A suspended app and a backgrounded tab are the same problem for the client:
 * the process stops running its timers and the stream dies quietly. The
 * done-when is "no writes are lost when the app is suspended or the tab is
 * backgrounded", so these tests drive the real subscription loop and a durable
 * outbox over a lifecycle the test fires by hand — a stub `LiveStreamFactory`
 * from #982, an injected `Platform` from #984 for the timers, and a stub
 * `fetch`. No socket, server or browser is involved.
 *
 * The outbox is driven by real time on purpose: `applyLifecycleEvent` awaits
 * the flush before it parks, and that await is the guarantee these tests are
 * about, so a fake clock would only stand between the write and its POST.
 */

import { decodeSync, makeHlc, type Action } from "@ebbjs/core";
import { createMemoryAdapter } from "@ebbjs/storage/memory";
import { describe, expect, it, vi } from "vitest";

import { createClient } from "./client";
import {
  applyLifecycleEvent,
  type AppLifecycle,
  type AppLifecycleEvent,
  type LifecycleActions,
} from "./lifecycle";
import { defaultPlatform, type Platform, type Timers } from "./platform";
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

// ---------------------------------------------------------------------------
// The host's side of the seam
// ---------------------------------------------------------------------------

/** A lifecycle the test fires; exactly the plain object #988 has to implement. */
const controllableLifecycle = (): AppLifecycle & {
  emit(event: AppLifecycleEvent): void;
  readonly listeners: number;
} => {
  const listeners = new Set<(event: AppLifecycleEvent) => void>();
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    emit(event) {
      for (const listener of listeners) listener(event);
    },
    get listeners() {
      return listeners.size;
    },
  };
};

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
  /** GSN the next catch-up reports as missed. `null` means nothing missed. */
  const state: { missed: Action | null; posted: Action[]; failSubmit: boolean } = {
    missed: null,
    posted: [],
    failSubmit: false,
  };
  const catchUpUrls: string[] = [];

  const factory: LiveStreamFactory = {
    open(options) {
      opens.push(options);
      const stream = createStubStream();
      streams.push(stream);
      return stream;
    },
  };

  const fetchImpl = vi.fn(async (url: string, init: RequestInit = {}) => {
    if (isListingRequest(url)) return emptyListingResponse(state.missed?.gsn ?? 0, "grp_1");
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
      if (state.failSubmit) return new Response("offline", { status: 503 });
      const body = decodeSync<{ actions: Action[] }>(init.body as Uint8Array);
      state.posted.push(...body.actions);
      return jsonResponse({ rejected: [] });
    }
    return jsonResponse({});
  }) as unknown as typeof fetch;

  return { factory, streams, opens, fetchImpl, state, catchUpUrls };
};

/** A catch-up that always reports an empty window, for the non-server cases. */
const quietFetch = () =>
  vi.fn(async (url: string) => {
    if (isListingRequest(url)) return emptyListingResponse();
    if (url.includes("/sync/groups/")) return emptyCatchUpResponse();
    if (url.includes("/sync/actions")) return jsonResponse({ rejected: [] });
    return jsonResponse({});
  }) as unknown as typeof fetch;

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
        subject_id: "todo_missed",
        component: "todo/title",
        method: "replace",
        data: { value: title, update_id: `u_${id}`, hlc },
      },
    ],
  };
};

const titleOf = async (client: ReturnType<typeof createClient>, id: string) => {
  const entity = await client.readLocalEntity(id);
  return (entity?.data.fields.title as { value?: unknown } | undefined)?.value;
};

describe("the lifecycle interface", () => {
  /**
   * #988 implements this for React Native and #988's browser host for the web,
   * but the interface is the client's: nothing here may need a `window`, a
   * `document`, a `navigator` or a real clock, and a Node process has to be
   * able to build the value it is given.
   */
  it("is a plain object with a subscribe method, with no host globals", () => {
    vi.stubGlobal("window", undefined);
    vi.stubGlobal("document", undefined);
    vi.stubGlobal("navigator", undefined);
    try {
      const lifecycle: AppLifecycle = { subscribe: () => () => {} };
      expect(typeof lifecycle.subscribe).toBe("function");
      const client = createClient({
        serverUrl: SERVER_URL,
        actorId: ACTOR_ID,
        fetchImpl: quietFetch(),
        lifecycle,
      });
      expect(client.state).toBe("connecting");
      client.close();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("maps suspend, background and offline onto one park", async () => {
    const calls: string[] = [];
    const actions: LifecycleActions = {
      park: () => calls.push("park"),
      flush: () => {
        calls.push("flush");
        return Promise.resolve();
      },
      persist: () => {
        calls.push("persist");
        return Promise.resolve();
      },
      stillParked: () => {
        calls.push("stillParked");
        return true;
      },
      sleep: () => calls.push("sleep"),
      wake: () => calls.push("wake"),
    };

    for (const event of ["suspend", "background", "offline"] as const) {
      await applyLifecycleEvent(event, actions);
    }
    expect(calls).toEqual([
      "park",
      "flush",
      "persist",
      "stillParked",
      "sleep",
      "park",
      "flush",
      "persist",
      "stillParked",
      "sleep",
      "park",
      "flush",
      "persist",
      "stillParked",
      "sleep",
    ]);
  });

  /**
   * The wake is recorded when it arrives, so the park re-reads the intent
   * after its awaits rather than sleeping on a decision made before them.
   */
  it("skips the sleep when a wake lands before the park settles", async () => {
    const calls: string[] = [];
    let parked = false;
    const actions: LifecycleActions = {
      park: () => {
        parked = true;
      },
      flush: () => {
        calls.push("flush");
        return Promise.resolve();
      },
      persist: () => {
        calls.push("persist");
        // The app comes back between the save and the sleep.
        parked = false;
        return Promise.resolve();
      },
      stillParked: () => parked,
      sleep: () => calls.push("sleep"),
      wake: () => calls.push("wake"),
    };

    await applyLifecycleEvent("suspend", actions);
    expect(calls).toEqual(["flush", "persist"]);
  });

  it("maps resume, foreground and online onto one wake", async () => {
    const wakes: unknown[] = [];
    const actions: LifecycleActions = {
      park: () => {},
      flush: () => Promise.resolve(),
      persist: () => Promise.resolve(),
      stillParked: () => true,
      sleep: () => {},
      wake: (options) => wakes.push(options),
    };

    await applyLifecycleEvent("resume", actions);
    await applyLifecycleEvent("foreground", actions);
    await applyLifecycleEvent("online", actions);
    expect(wakes).toEqual([{ handshake: true }, { handshake: true }, { handshake: true }]);
  });

  /**
   * The decision that a wake is a no-op belongs to the client, which alone
   * knows whether it parked anything: a browser that reports `visibilitychange`
   * on a client that never parked would otherwise run a catch-up and open a
   * stream the app never asked for.
   */
  it("always hands a wake to the client, which decides whether it applies", async () => {
    const wakes: unknown[] = [];
    const actions: LifecycleActions = {
      park: () => {},
      flush: () => Promise.resolve(),
      persist: () => Promise.resolve(),
      stillParked: () => true,
      sleep: () => {},
      wake: (options) => wakes.push(options),
    };

    await applyLifecycleEvent("resume", actions);
    expect(wakes).toEqual([{ handshake: true }]);
  });
});

describe("a client with no lifecycle option", () => {
  it("subscribes to nothing and runs today's path", async () => {
    const server = stubServer();
    const client = createClient({
      serverUrl: SERVER_URL,
      actorId: ACTOR_ID,
      fetchImpl: server.fetchImpl,
      stream: server.factory,
      reconnectInitialMs: 1,
      reconnectMaxMs: 5,
      replicaSaveIntervalMs: 0,
      replicaSaveEvery: 0,
    });

    const unsubscribe = client.subscribe(["grp_1"], 0, () => {});
    await waitFor(() => server.streams.length === 1);
    await waitFor(() => client.state === "live");

    await client.write([localPut("act_plain", ACTOR_ID)]);
    expect(server.state.posted.map((action) => action.id)).toEqual(["act_plain"]);
    expect(client.outbox.size("pending")).toBe(0);

    unsubscribe();
    client.close();
  });
});

describe("Suspend keeps the writes a suspended process would lose", () => {
  /**
   * The done-when. The write is still behind the flush debounce when the app
   * suspends — the state a backgrounded tab is in when the OS stops running
   * its timers — so the flush has to happen on the suspend, not on a timer.
   */
  it("flushes a write whose debounce timer has not fired, then saves the replica", async () => {
    const server = stubServer();
    const storage = createMemoryAdapter();
    const lifecycle = controllableLifecycle();
    const client = createClient({
      serverUrl: SERVER_URL,
      actorId: ACTOR_ID,
      storage,
      fetchImpl: server.fetchImpl,
      stream: server.factory,
      lifecycle,
      replicaSaveIntervalMs: 0,
    });

    client.subscribe(["grp_1"], 0, () => {});
    await waitFor(() => client.state === "live");
    expect(lifecycle.listeners).toBe(1);

    // Not awaited: its debounce has not fired, so the POST has not happened.
    const writing = client.write([localPut("act_suspend", ACTOR_ID)]);
    await waitFor(() => client.outbox.size("pending") === 1);
    expect(server.state.posted).toEqual([]);

    lifecycle.emit("suspend");
    await writing;
    await waitFor(() => server.state.posted.length === 1);

    expect(server.state.posted.map((action) => action.id)).toEqual(["act_suspend"]);
    expect(client.outbox.size("pending")).toBe(0);
    expect(client.outbox.size("acknowledged")).toBe(1);

    // The save the suspend awaits is what a suspended process gets to finish.
    // An unconfirmed write lives in the durable outbox, not the replica
    // record, so the record proving the save ran is the revision its
    // optimistic apply moved, and the entry proving the write survived is the
    // acknowledged row in the store.
    const record = await storage.replica.load();
    expect(record).not.toBeNull();
    expect(record?.revision).toBeGreaterThan(0);
    const [durable] = await storage.outbox.list();
    expect(durable.status).toBe("acknowledged");
    expect(durable.action.id).toBe("act_suspend");

    // The park lands after the flush and the save it awaited, so wait for it.
    await waitFor(() => server.streams[0].closed);
    expect(client.state).toBe("reconnecting");
    client.close();
  });

  it("holds the wire while offline, then posts on online", async () => {
    const server = stubServer();
    const lifecycle = controllableLifecycle();
    const client = createClient({
      serverUrl: SERVER_URL,
      actorId: ACTOR_ID,
      fetchImpl: server.fetchImpl,
      stream: server.factory,
      lifecycle,
      replicaSaveIntervalMs: 0,
    });

    client.subscribe(["grp_1"], 0, () => {});
    await waitFor(() => client.state === "live");

    lifecycle.emit("offline");
    // Let the park's flush and save settle; the gate is closed either way.
    await waitFor(() => client.state === "reconnecting");
    await waitFor(async () => client.outbox.size("pending") === 0);

    // The write is durable and pending: `write()` reports the held gate, the
    // entry stays in the outbox and nothing reaches the server.
    const writing = client.write([localPut("act_offline", ACTOR_ID)]);
    await writing.catch(() => {});
    await waitFor(() => client.outbox.size("pending") === 1);
    expect(server.state.posted).toEqual([]);

    lifecycle.emit("online");
    await waitFor(() => server.state.posted.length === 1);
    expect(server.state.posted.map((action) => action.id)).toEqual(["act_offline"]);
    await waitFor(() => client.outbox.size("pending") === 0);

    client.close();
  });

  it("keeps the entry pending when the suspend's flush cannot reach the server", async () => {
    const server = stubServer();
    server.state.failSubmit = true;
    const storage = createMemoryAdapter();
    const lifecycle = controllableLifecycle();
    const client = createClient({
      serverUrl: SERVER_URL,
      actorId: ACTOR_ID,
      storage,
      fetchImpl: server.fetchImpl,
      stream: server.factory,
      lifecycle,
      replicaSaveIntervalMs: 0,
    });

    client.subscribe(["grp_1"], 0, () => {});
    await waitFor(() => client.state === "live");

    const writing = client.write([localPut("act_unreachable", ACTOR_ID)]);
    await writing.catch(() => {});
    lifecycle.emit("suspend");

    await waitFor(async () => (await storage.outbox.list()).length === 1);
    const [entry] = await storage.outbox.list();
    expect(entry.status).toBe("pending");
    expect(entry.action.id).toBe("act_unreachable");

    // The retry the failed flush would have armed is not left armed: the
    // suspension owns the wait, and the wake resumes it.
    expect(client.outbox.size("pending")).toBe(1);

    client.close();
  });
});

describe("Resume is a reconnect with a different reason", () => {
  it("closes and reopens the stream from the advanced cursor, catching up the missed window", async () => {
    const server = stubServer();
    const lifecycle = controllableLifecycle();
    const client = createClient({
      serverUrl: SERVER_URL,
      actorId: ACTOR_ID,
      fetchImpl: server.fetchImpl,
      stream: server.factory,
      lifecycle,
      reconnectInitialMs: 1,
      reconnectMaxMs: 5,
      replicaSaveIntervalMs: 0,
    });

    const events: SSEEvent[] = [];
    client.subscribe(["grp_1"], 0, (event) => events.push(event));
    await waitFor(() => server.streams.length === 1);
    await waitFor(() => client.state === "live");

    // A live event advances the cursors the way a real receipt does.
    server.streams[0].push({
      type: "data",
      action: serverAction("act_live", 4, "Live"),
    });
    await waitFor(async () => (await titleOf(client, "todo_missed")) === "Live");
    server.state.missed = serverAction("act_while_away", 6, "While away");

    lifecycle.emit("suspend");
    await waitFor(() => server.streams[0].closed);
    expect(client.state).toBe("reconnecting");
    // No attempt was spent and no timer was armed while the app was away.
    expect(server.opens).toHaveLength(1);

    lifecycle.emit("resume");
    await waitFor(() => server.streams.length === 2);
    await waitFor(() => client.state === "live");

    // The missed window was caught up through the ordinary rebase phase and
    // surfaced to the caller's callback like any other reconnect.
    expect(await titleOf(client, "todo_missed")).toBe("While away");
    expect(
      events.some((event) => event.type === "data" && event.action.id === "act_while_away"),
    ).toBe(true);
    // The missed window is requested from the last applied position and the
    // stream then opens above what that window delivered, so a suspension costs
    // at most a re-delivery, never a gap.
    expect(server.catchUpUrls.at(-1)).toContain("offset=4");
    expect(server.opens[1].cursor).toBe(6);

    client.close();
  });

  it("re-handshakes when a handshake has already run", async () => {
    const server = stubServer();
    const lifecycle = controllableLifecycle();
    const handshakes: string[] = [];
    const fetchImpl = vi.fn(async (url: string, init: RequestInit = {}) => {
      if (url.includes("/sync/handshake")) {
        handshakes.push(url);
        return jsonResponse({
          actor_id: ACTOR_ID,
          groups: [
            {
              id: "grp_1",
              apps: null,
              permissions: [],
              cursor_valid: true,
              reason: null,
              cursor: 0,
            },
          ],
        });
      }
      return server.fetchImpl(url, init);
    }) as unknown as typeof fetch;

    const client = createClient({
      serverUrl: SERVER_URL,
      actorId: ACTOR_ID,
      fetchImpl,
      stream: server.factory,
      lifecycle,
      replicaSaveIntervalMs: 0,
    });

    await client.handshake();
    expect(handshakes).toHaveLength(1);

    client.subscribe(["grp_1"], 0, () => {});
    await waitFor(() => client.state === "live");
    lifecycle.emit("suspend");
    await waitFor(() => server.streams[0].closed);
    lifecycle.emit("resume");
    await waitFor(() => server.streams.length === 2);

    expect(handshakes).toHaveLength(2);
    client.close();
  });

  /**
   * A suspension is not a transport failure. `reconnectAttempt` is spent only by
   * `scheduleReconnect`, and reset only by a received event, so a client that
   * had used two attempts before the app went away must warn "attempt 3" on
   * the drop after the resume — not "attempt 1", which is what a suspension
   * that reset or spent the budget would report.
   */
  it("spends no reconnect attempt on the suspension", async () => {
    const streams: StubStream[] = [];
    const factory: LiveStreamFactory = {
      open() {
        const stream = createStubStream();
        streams.push(stream);
        return stream;
      },
    };
    const lifecycle = controllableLifecycle();
    const client = createClient({
      serverUrl: SERVER_URL,
      actorId: ACTOR_ID,
      fetchImpl: quietFetch(),
      stream: factory,
      lifecycle,
      reconnectInitialMs: 1,
      reconnectMaxMs: 1,
      replicaSaveIntervalMs: 0,
    });
    const warnings: string[] = [];
    vi.spyOn(console, "warn").mockImplementation((message: string) => {
      warnings.push(String(message));
    });

    client.subscribe(["grp_1"], 0, () => {});
    await waitFor(() => streams.length === 1);

    // Spent attempts are only reset by a received event, and this stream never
    // delivers one, so the counter stands at two when the app goes away.
    streams[0].close();
    await waitFor(() => streams.length === 2);
    streams[1].close();
    await waitFor(() => streams.length === 3);
    expect(warnings.filter((message) => message.includes("attempt")).at(-1)).toContain("attempt 2");

    lifecycle.emit("suspend");
    await waitFor(() => streams[2].closed);
    lifecycle.emit("resume");
    await waitFor(() => streams.length === 4);
    // The suspension itself logged no attempt.
    const afterResume = warnings.filter((message) => message.includes("attempt")).length;
    expect(afterResume).toBe(2);

    streams[3].close();
    await waitFor(() => streams.length === 5);
    expect(warnings.filter((message) => message.includes("attempt")).at(-1)).toContain("attempt 3");

    vi.restoreAllMocks();
    client.close();
  });

  it("leaves a streamless client resting after a resume", async () => {
    const lifecycle = controllableLifecycle();
    const listed = vi.fn(async (url: string) => {
      if (isListingRequest(url)) return emptyListingResponse();
      if (url.includes("/sync/groups/")) return emptyCatchUpResponse();
      return jsonResponse({});
    });
    const opens: StreamOpenOptions[] = [];
    const client = createClient({
      serverUrl: SERVER_URL,
      actorId: ACTOR_ID,
      fetchImpl: listed as unknown as typeof fetch,
      stream: {
        open(options) {
          opens.push(options);
          return null;
        },
      },
      lifecycle,
      replicaSaveIntervalMs: 0,
    });

    client.subscribe(["grp_1"], 0, () => {});
    await waitFor(() => opens.length === 1);
    // A streamless client rests at the readiness checkpoint's state.
    expect(client.state).toBe("connecting");
    expect(client.flushScheduler.ready).toBe(true);

    lifecycle.emit("suspend");
    await waitFor(() => !client.flushScheduler.ready);
    lifecycle.emit("resume");

    // The resume re-runs the catch-up and asks the factory again, which still
    // answers `null`: nothing was opened to close, and the client rests again.
    await waitFor(() => opens.length === 2);
    expect(client.state).toBe("connecting");
    await waitFor(() => client.flushScheduler.ready);

    client.close();
  });
});

describe("A parked client's timers", () => {
  /**
   * A suspended process cannot run a timer, so a park that armed one — the
   * reconnect backoff, a flush retry — would be a wait nobody completes. The
   * injected `Platform` is the only clock involved, so `armed` is the whole
   * story.
   */
  it("arms nothing while parked", async () => {
    let clock = 0;
    let nextId = 1;
    const pending = new Map<number, { at: number; callback: () => void }>();
    const timers: Timers = {
      setTimeout: (callback, delayMs) => {
        const id = nextId++;
        pending.set(id, { at: clock + delayMs, callback });
        return id;
      },
      clearTimeout: (handle) => {
        pending.delete(handle as number);
      },
      setInterval: (callback, intervalMs) => {
        const id = nextId++;
        pending.set(id, { at: clock + intervalMs, callback });
        return id;
      },
      clearInterval: (handle) => {
        pending.delete(handle as number);
      },
    };
    const platform: Platform = {
      ...defaultPlatform(),
      timers,
      now: () => clock,
      monotonicNow: () => clock,
    };

    const lifecycle = controllableLifecycle();
    const streams: StubStream[] = [];
    const client = createClient({
      serverUrl: SERVER_URL,
      actorId: ACTOR_ID,
      platform,
      fetchImpl: vi.fn(async (url: string) => {
        if (isListingRequest(url)) return emptyListingResponse();
        if (url.includes("/sync/groups/")) return emptyCatchUpResponse();
        if (url.includes("/sync/actions")) return jsonResponse({ rejected: [] });
        return jsonResponse({});
      }) as unknown as typeof fetch,
      stream: {
        open() {
          const stream = createStubStream();
          streams.push(stream);
          return stream;
        },
      },
      lifecycle,
      replicaSaveIntervalMs: 0,
      reconnectInitialMs: 5,
      reconnectMaxMs: 5,
    });

    client.subscribe(["grp_1"], 0, () => {});
    await waitFor(() => streams.length === 1);
    await waitFor(() => client.state === "live");
    expect(pending.size).toBe(0);

    lifecycle.emit("suspend");
    await waitFor(() => streams[0].closed);
    expect(pending.size).toBe(0);

    lifecycle.emit("resume");
    await waitFor(() => streams.length === 2);
    await waitFor(() => client.state === "live");
    expect(pending.size).toBe(0);

    client.close();
    clock = 0;
  });
});

describe("A park races a wake", () => {
  /**
   * The backoff wait is the one place a park can land with the stream already
   * closed (`scheduleReconnect`'s `finally` closed it), so the early return
   * that used to sit before the timer was cleared left the timer armed and the
   * loop asleep. The wake then found no parked loop and started a second one
   * beside it: two streams open, and every event delivered twice.
   */
  it("parks a loop that is waiting out the backoff, and wakes it exactly once", async () => {
    const server = stubServer();
    const lifecycle = controllableLifecycle();
    const client = createClient({
      serverUrl: SERVER_URL,
      actorId: ACTOR_ID,
      fetchImpl: server.fetchImpl,
      stream: server.factory,
      lifecycle,
      replicaSaveIntervalMs: 0,
      // Long enough that the park and the wake both land inside the wait.
      reconnectInitialMs: 200,
      reconnectMaxMs: 200,
    });

    const events: SSEEvent[] = [];
    client.subscribe(["grp_1"], 0, (event) => events.push(event));
    await waitFor(() => client.state === "live");
    expect(server.streams).toHaveLength(1);

    // The server closes the stream; the loop arms its backoff timer.
    server.streams[0].close();
    await waitFor(() => client.state === "reconnecting");

    lifecycle.emit("suspend");
    await new Promise((resolve) => setTimeout(resolve, 10));
    lifecycle.emit("resume");
    await waitFor(() => client.state === "live");
    // Let the timer the park was supposed to clear run out if it is still armed.
    await new Promise((resolve) => setTimeout(resolve, 400));

    expect(server.streams.filter((stream) => !stream.closed)).toHaveLength(1);
    expect(server.streams).toHaveLength(2);

    // Two live streams are two concurrent drains of the same Action: a push
    // into the one stream the client kept must reach the caller once.
    server.streams[1].push({ type: "data", action: serverAction("act_once", 7, "Once") });
    await waitFor(() => events.filter((event) => event.type === "data").length >= 1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(
      events.filter((event) => event.type === "data" && event.action.id === "act_once"),
    ).toHaveLength(1);

    client.close();
  }, 20_000);

  /**
   * The park is flush → persist → sleep, and the sleep used to be decided
   * before those awaits: a wake that landed inside them saw `suspended` false
   * and returned, and the park then closed the stream the wake had reopened.
   * The gate stayed held with nothing left to release it, because the host had
   * already reported `online` and has no reason to report it twice.
   */
  it("does not park a client that woke while the flush and the save were in flight", async () => {
    let releasePost: (() => void) | null = null;
    const postGate = new Promise<void>((resolve) => {
      releasePost = resolve;
    });
    const streams: StubStream[] = [];
    const lifecycle = controllableLifecycle();
    const fetchImpl = vi.fn(async (url: string, _init: RequestInit = {}) => {
      if (isListingRequest(url)) return emptyListingResponse();
      if (url.includes("/sync/groups/")) return emptyCatchUpResponse();
      if (url.includes("/sync/actions")) {
        await postGate;
        return jsonResponse({ rejected: [] });
      }
      return jsonResponse({});
    }) as unknown as typeof fetch;
    const client = createClient({
      serverUrl: SERVER_URL,
      actorId: ACTOR_ID,
      fetchImpl,
      stream: {
        open() {
          const stream = createStubStream();
          streams.push(stream);
          return stream;
        },
      },
      lifecycle,
      replicaSaveIntervalMs: 0,
      reconnectInitialMs: 1,
      reconnectMaxMs: 5,
    });

    client.subscribe(["grp_1"], 0, () => {});
    await waitFor(() => client.state === "live");

    // A write whose POST is still outstanding when the app goes away: the
    // park's flush joins the in-flight promise instead of returning at once.
    void client.write([localPut("act_in_flight", ACTOR_ID)]).catch(() => {});
    await waitFor(() => client.outbox.size("pending") === 1);
    lifecycle.emit("offline");
    await new Promise((resolve) => setTimeout(resolve, 5));
    lifecycle.emit("online");

    // The POST settles only now, after the wake, so the park resumes behind it.
    releasePost!();
    await waitFor(() => client.flushScheduler.ready);
    await new Promise((resolve) => setTimeout(resolve, 100));

    // The gate is the whole bug: held with no event left to release it, every
    // later write() failed forever.
    expect(client.flushScheduler.ready).toBe(true);
    expect(client.state).toBe("live");
    await expect(client.write([localPut("act_after_wake", ACTOR_ID)])).resolves.toEqual({
      rejected: [],
    });
    await waitFor(() => client.outbox.size("pending") === 0);

    client.close();
  }, 20_000);
});

describe("Offline and online move the state machine by its documented table", () => {
  it("reports reconnecting offline and connecting then live on a network return", async () => {
    const server = stubServer();
    const lifecycle = controllableLifecycle();
    const states: string[] = [];
    const client = createClient({
      serverUrl: SERVER_URL,
      actorId: ACTOR_ID,
      fetchImpl: server.fetchImpl,
      stream: server.factory,
      lifecycle,
      replicaSaveIntervalMs: 0,
    });
    client.onStateChange((state) => states.push(state));

    client.subscribe(["grp_1"], 0, () => {});
    await waitFor(() => client.state === "live");
    lifecycle.emit("offline");
    await waitFor(() => client.state === "reconnecting");
    lifecycle.emit("online");
    await waitFor(() => states.includes("connecting"));
    await waitFor(() => client.state === "live");

    expect(states).toEqual(["connecting", "live", "reconnecting", "connecting", "live"]);
    client.close();
  });
});
