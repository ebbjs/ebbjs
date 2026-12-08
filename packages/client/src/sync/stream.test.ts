/**
 * The live stream as an interface (#982).
 *
 * Every test here supplies its own {@link LiveStreamFactory} and drives a stub
 * stream, so no socket, server or browser is involved and the client's
 * behaviour is pinned as depending on the interface rather than on `sse.ts`.
 * The one exception is the test that the default factory *is* the SSE one,
 * which every other client test already relies on implicitly.
 */

import { componentName, makeHlc, type Action } from "@ebbjs/core";
import { describe, expect, it, vi } from "vitest";

import { createClient } from "./client";
import { defaultPlatform, type Platform } from "./platform";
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

/** A stream the test pushes events into, standing in for a transport. */
interface StubStream extends LiveStream {
  push(event: SSEEvent): void;
  /** End the iterator the way a server-side close does. */
  end(): void;
  readonly closed: boolean;
}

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
    end() {
      ended = true;
      settleWaiters();
    },
    get closed() {
      return closed;
    },
  };
};

/** A factory whose streams the test drives; every `open` is recorded. */
const stubFactory = () => {
  const opens: StreamOpenOptions[] = [];
  const streams: StubStream[] = [];
  const factory: LiveStreamFactory = {
    open(options) {
      opens.push(options);
      const stream = createStubStream();
      streams.push(stream);
      return stream;
    },
  };
  return { factory, opens, streams };
};

/** A factory that answers `null`: this instance runs no stream. */
const noStreamFactory = () => {
  const opens: StreamOpenOptions[] = [];
  const factory: LiveStreamFactory = {
    open(options) {
      opens.push(options);
      return null;
    },
  };
  return { factory, opens };
};

/** A catch-up-only server: no live response is ever expected from it. */
const catchUpFetch = (actions: readonly Action[] = []) =>
  vi.fn(async (url: string) => {
    if (isListingRequest(url)) return emptyListingResponse(0, "grp_1");
    if (url.includes("/sync/groups/")) {
      return jsonResponse(actions, { "stream-next-offset": "0", "stream-up-to-date": "true" });
    }
    if (url.includes("/sync/actions")) return jsonResponse({ rejected: [] });
    return jsonResponse({});
  }) as unknown as ReturnType<typeof vi.fn> & typeof fetch;

const action = (opts: { id: string; gsn: number; title: string; entityId?: string }): Action => {
  const hlc = makeHlc(1711036800000, opts.gsn);
  return {
    id: opts.id,
    actor_id: "a_peer",
    hlc,
    gsn: opts.gsn,
    updates: [
      {
        id: `u_${opts.id}`,
        subject_id: opts.entityId ?? "todo_1",
        component: componentName("todo", "title"),
        method: "replace",
        data: { value: opts.title, update_id: `u_${opts.id}`, hlc },
      },
    ],
  };
};

const dataEvent = (opts: { id: string; gsn: number; title: string }): SSEEvent => ({
  type: "data",
  action: action(opts),
});

describe("a supplied LiveStreamFactory drives the client", () => {
  it("opens with the computed resume point and applies a scripted data event", async () => {
    const { factory, opens, streams } = stubFactory();
    const fetchImpl = catchUpFetch();
    const client = createClient({
      serverUrl: SERVER_URL,
      actorId: ACTOR_ID,
      fetchImpl,
      stream: factory,
      reconnectInitialMs: 1,
      reconnectMaxMs: 5,
      replicaSaveIntervalMs: 0,
    });

    const events: SSEEvent[] = [];
    const unsubscribe = client.subscribe(["grp_1"], 0, (event) => events.push(event));

    await waitFor(() => streams.length === 1);
    expect(opens[0]).toEqual({ groupIds: ["grp_1"], cursor: 0, actorId: ACTOR_ID });
    await waitFor(() => client.state === "live");

    streams[0].push(dataEvent({ id: "act_live", gsn: 4, title: "From the feed" }));
    await waitFor(async () => (await client.readLocalEntity("todo_1")) !== null);

    const entity = await client.readLocalEntity("todo_1");
    const title = entity?.data.fields.title as { value?: unknown } | undefined;
    expect(title?.value).toBe("From the feed");
    expect(events.some((event) => event.type === "data" && event.action.id === "act_live")).toBe(
      true,
    );

    // The receipt advanced the cursors, which is what the next connection
    // attempt resumes from.
    streams[0].end();
    await waitFor(() => opens.length === 2);
    expect(opens[1].cursor).toBe(4);

    unsubscribe();
    client.close();
  });

  it("lands a presence packet in client.presence", async () => {
    const { factory, streams } = stubFactory();
    const client = createClient({
      serverUrl: SERVER_URL,
      actorId: ACTOR_ID,
      fetchImpl: catchUpFetch(),
      stream: factory,
      replicaSaveIntervalMs: 0,
    });

    const unsubscribe = client.subscribe(["grp_1"], 0, () => {});
    await waitFor(() => streams.length === 1);

    streams[0].push({
      type: "presence",
      presence: {
        actor_id: "a_peer",
        entity_id: "doc_1",
        data: { channel: "cursor", value: { line: 3 } },
      },
    });

    await waitFor(() => client.presence.forEntity("doc_1", "cursor").has("a_peer"));
    expect(client.presence.forEntity("doc_1", "cursor").get("a_peer")?.data).toEqual({ line: 3 });

    unsubscribe();
    client.close();
  });

  it("re-handshakes on control.groups_changed and reopens with the gained group", async () => {
    const { factory, opens, streams } = stubFactory();
    const membership = ["grp_1"];
    const fetchImpl = vi.fn(async (input: string | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/sync/handshake")) {
        return jsonResponse({
          actor_id: ACTOR_ID,
          groups: membership.map((id) => ({
            id,
            apps: null,
            permissions: ["todo.*"],
            cursor_valid: true,
            reason: null,
            cursor: 0,
          })),
        });
      }
      if (isListingRequest(url)) return emptyListingResponse(0, "grp_1");
      if (url.includes("/sync/groups/")) return emptyCatchUpResponse();
      return jsonResponse({});
    }) as unknown as typeof fetch;

    const client = createClient({
      serverUrl: SERVER_URL,
      actorId: ACTOR_ID,
      fetchImpl,
      stream: factory,
      replicaSaveIntervalMs: 0,
    });

    await client.handshake();
    const unsubscribe = client.subscribe(["grp_1"], () => {});
    await waitFor(() => streams.length === 1);
    await waitFor(() => client.state === "live");

    membership.push("g_new");
    streams[0].push({ type: "control", control: { groups_changed: true, reason: "membership" } });

    await waitFor(() => opens.length === 2);
    expect(opens[1].groupIds).toEqual(["grp_1", "g_new"]);

    unsubscribe();
    client.close();
  });
});

describe("teardown closes the supplied stream", () => {
  it("closing the subscription closes the stub stream and stops draining it", async () => {
    const { factory, streams } = stubFactory();
    const client = createClient({
      serverUrl: SERVER_URL,
      actorId: ACTOR_ID,
      fetchImpl: catchUpFetch(),
      stream: factory,
      replicaSaveIntervalMs: 0,
    });

    const events: SSEEvent[] = [];
    const unsubscribe = client.subscribe(["grp_1"], 0, (event) => events.push(event));
    await waitFor(() => streams.length === 1);
    await waitFor(() => client.state === "live");

    streams[0].push(dataEvent({ id: "act_before", gsn: 1, title: "Before" }));
    await waitFor(() => events.length === 1);

    unsubscribe();
    expect(streams[0].closed).toBe(true);

    streams[0].push(dataEvent({ id: "act_after", gsn: 2, title: "After" }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(events).toHaveLength(1);

    client.close();
  });

  it("client.close() closes the stub stream", async () => {
    const { factory, streams } = stubFactory();
    const client = createClient({
      serverUrl: SERVER_URL,
      actorId: ACTOR_ID,
      fetchImpl: catchUpFetch(),
      stream: factory,
      replicaSaveIntervalMs: 0,
    });

    client.subscribe(["grp_1"], 0, () => {});
    await waitFor(() => streams.length === 1);
    await waitFor(() => client.state === "live");

    client.close();
    expect(streams[0].closed).toBe(true);
    expect(client.state).toBe("offline");
  });
});

/**
 * The default host timers with every armed handle's delay recorded, so a test
 * can assert what the client armed instead of sleeping and hoping. Timers still
 * fire on real time — only the assertion is deterministic.
 */
const recordingPlatform = (): { platform: Platform; armed: number[] } => {
  const armed: number[] = [];
  const host = defaultPlatform();
  return {
    armed,
    platform: {
      ...host,
      timers: {
        ...host.timers,
        setTimeout: (callback, delayMs, options) => {
          armed.push(delayMs);
          return host.timers.setTimeout(callback, delayMs, options);
        },
        setInterval: (callback, intervalMs) => {
          armed.push(intervalMs);
          return host.timers.setInterval(callback, intervalMs);
        },
      },
    },
  };
};

describe("a factory that runs no stream", () => {
  it("runs the catch-up, opens nothing, arms no timer and never reports live", async () => {
    const { factory, opens } = noStreamFactory();
    const missed = action({ id: "act_missed", gsn: 3, title: "Caught up" });
    const { platform, armed } = recordingPlatform();
    const client = createClient({
      serverUrl: SERVER_URL,
      actorId: ACTOR_ID,
      fetchImpl: catchUpFetch([missed]),
      stream: factory,
      reconnectInitialMs: 1,
      reconnectMaxMs: 5,
      platform,
      replicaSaveIntervalMs: 0,
    });

    const states: string[] = [];
    client.onStateChange((state) => states.push(state));
    const events: SSEEvent[] = [];
    client.subscribe(["grp_1"], 0, (event) => events.push(event));

    // The catch-up is this instance's whole sync, so its window still lands.
    await waitFor(async () => (await client.readLocalEntity("todo_1")) !== null);
    expect(events.some((event) => event.type === "data")).toBe(true);

    // The factory answering `null` is the loop's last step and everything
    // after it runs on the promise queue, which empties before the next poll:
    // a timer armed there is already in `armed` when this returns.
    await waitFor(() => opens.length === 1);
    expect(armed).toEqual([]);
    expect(states).not.toContain("live");
    expect(states).not.toContain("reconnecting");
    // `connecting` is where `subscribe` left it; nothing moves it once the
    // factory answers `null`. A streamless client therefore sits in a state
    // that claims a handshake is in progress — the false surface this slice
    // documents rather than fixes, because reporting a feed health it does not
    // have belongs to #986.
    expect(client.state).toBe("connecting");

    client.close();
  });

  it("leaves the client usable for reads and writes", async () => {
    const { factory } = noStreamFactory();
    const fetchImpl = catchUpFetch();
    const client = createClient({
      serverUrl: SERVER_URL,
      actorId: ACTOR_ID,
      fetchImpl,
      stream: factory,
      replicaSaveIntervalMs: 0,
    });

    client.subscribe(["grp_1"], 0, () => {});
    await waitFor(() =>
      fetchImpl.mock.calls.some(([url]) => String(url).includes("/sync/groups/")),
    );

    // The flush gate was released at the readiness checkpoint, so a write is
    // not parked behind a stream that will never open.
    await client.write([localPut("act_local", ACTOR_ID)]);
    expect(fetchImpl.mock.calls.some(([url]) => String(url).includes("/sync/actions"))).toBe(true);
    expect(await client.readLocalEntity("todo_1")).not.toBeNull();

    client.close();
  });
});

describe("the default stream factory", () => {
  it("opens an SSE stream when no `stream` option is given", async () => {
    const liveUrls: string[] = [];
    const controller = { current: null as ReadableStreamDefaultController<Uint8Array> | null };
    const fetchImpl = vi.fn(async (url: string) => {
      if (isListingRequest(url)) return emptyListingResponse(0, "grp_1");
      if (url.includes("/sync/groups/")) return emptyCatchUpResponse();
      if (url.includes("/sync/live")) {
        liveUrls.push(url);
        return new Response(
          new ReadableStream<Uint8Array>({
            start(streamController) {
              controller.current = streamController;
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      return jsonResponse({});
    }) as unknown as typeof fetch;

    const client = createClient({
      serverUrl: SERVER_URL,
      actorId: ACTOR_ID,
      fetchImpl,
      replicaSaveIntervalMs: 0,
    });

    const events: SSEEvent[] = [];
    const unsubscribe = client.subscribe(["grp_1"], 0, (event) => events.push(event));

    await waitFor(() => liveUrls.length === 1);
    expect(liveUrls[0]).toContain("/sync/live");
    expect(liveUrls[0]).toContain("cursor=0");
    await waitFor(() => client.state === "live");

    // The wiring is the SSE transport itself, not just a prompt HTTP request.
    controller.current?.enqueue(
      new TextEncoder().encode(
        `event: presence\ndata: ${JSON.stringify({
          actor_id: "a_peer",
          entity_id: "doc_1",
          data: { channel: "cursor", value: { line: 1 } },
        })}\n\n`,
      ),
    );
    await waitFor(() => events.some((event) => event.type === "presence"));

    unsubscribe();
    client.close();
  });
});

describe("reconnect and backoff through the injected factory", () => {
  it("reconnects a stream that ends immediately with the same backoff", async () => {
    const { platform, armed: delayed } = recordingPlatform();
    let opens = 0;
    const stream: LiveStreamFactory = {
      open() {
        opens += 1;
        const stub = createStubStream();
        stub.end();
        return stub;
      },
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const client = createClient({
      serverUrl: SERVER_URL,
      actorId: ACTOR_ID,
      fetchImpl: catchUpFetch(),
      stream,
      reconnectInitialMs: 1,
      reconnectMaxMs: 100,
      platform,
      replicaSaveIntervalMs: 0,
    });

    const states: string[] = [];
    client.onStateChange((state) => states.push(state));
    const unsubscribe = client.subscribe(["grp_1"], 0, () => {});

    await waitFor(() => opens >= 4);
    // A stream that closed before yielding anything never resets the
    // counter, so the attempt cap still climbs: 1ms, 2ms, 4ms.
    expect(delayed.slice(0, 3)).toEqual([1, 2, 4]);
    expect(states).toContain("reconnecting");

    unsubscribe();
    client.close();
    warn.mockRestore();
  });

  // A transport error whose message happens to read like the old no-stream
  // sentinel must stay a transient failure: the loop's stop condition is a
  // typed outcome, not a string an error message can collide with.
  it("reconnects when the factory's `open` throws `no stream`", async () => {
    const { platform, armed: delayed } = recordingPlatform();
    let opens = 0;
    const stream: LiveStreamFactory = {
      open() {
        opens += 1;
        throw new Error("no stream");
      },
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const client = createClient({
      serverUrl: SERVER_URL,
      actorId: ACTOR_ID,
      fetchImpl: catchUpFetch(),
      stream,
      reconnectInitialMs: 1,
      reconnectMaxMs: 100,
      platform,
      replicaSaveIntervalMs: 0,
    });

    const states: string[] = [];
    client.onStateChange((state) => states.push(state));
    const unsubscribe = client.subscribe(["grp_1"], 0, () => {});

    await waitFor(() => opens >= 4);
    expect(delayed.slice(0, 3)).toEqual([1, 2, 4]);
    expect(states).toContain("reconnecting");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("SSE no stream; reconnecting in"));

    unsubscribe();
    client.close();
    warn.mockRestore();
  });
});
