/**
 * The live stream as a value the client is handed, rather than a transport it
 * imports (#982).
 *
 * Two things about today's SSE stream belong to the host, not to the client:
 * where events come from, and whether this instance runs a stream at all.
 * #986's non-writer instance follows the writer's index feed instead and runs
 * no stream of its own (ADR 0003, ADR 0004), and #988's React Native host may
 * carry the same events over another transport. Both are a
 * {@link LiveStreamFactory} passed as `createClient({ stream })`.
 *
 * `events()` yields {@link SSEEvent}: the seam replaces the transport and the
 * decision to open, not the event vocabulary. It decides where events come
 * from and whether a stream runs at all; a reader's index feed is a separate
 * interface with its own message type (#986).
 */

import { openSSEStream } from "./sse";
import type { SSEEvent } from "./types";

/** The live feed the client drains. One instance per connection attempt. */
export interface LiveStream {
  /** Events in arrival order; the iterator ends when the stream closes. */
  events(): AsyncIterableIterator<SSEEvent>;
  /** Stop the stream and release its resources. Idempotent. */
  close(): void;
}

/** Everything a stream needs to open for one connection attempt. */
export interface StreamOpenOptions {
  readonly groupIds: readonly string[];
  /** GSN to resume from — the client's computed resume cursor. */
  readonly cursor: number;
  readonly actorId: string;
}

/**
 * Supplies the live feed, once per connection attempt.
 *
 * Answering `null` is how an instance says it runs no stream: a factory that
 * has no writer to follow returns nothing rather than a stream that never
 * yields, so the client cannot mistake "not my feed" for "not connected yet".
 * The client runs its catch-up and then stops there: no live subscription and
 * no reconnect attempt. The connection state stays at `connecting` — a
 * streamless client is on its catch-up, and reporting its feed health is
 * #986's.
 */
export interface LiveStreamFactory {
  /** Open this instance's feed, or `null` when this instance runs no stream. */
  open(options: StreamOpenOptions): LiveStream | null;
}

/** What the default SSE factory needs to build its `/sync/live` URL. */
export interface SseStreamFactoryOptions {
  /** Server base URL (e.g., "http://localhost:4000"). */
  readonly serverUrl: string;
  /**
   * Fetch to open with. Defaults, inside `openSSEStream`, to
   * `globalThis.fetch`.
   */
  readonly fetchImpl?: typeof fetch;
}

/**
 * The default factory: the SSE stream the client has always drained, so a
 * client that supplies no `stream` option runs exactly today's path.
 *
 * `openSSEStream` keeps its own URL building, headers, error surfacing and
 * `events()` / `close()` semantics. Its `SSESubscription` satisfies
 * {@link LiveStream} structurally; the `closed` promise it also carries stays
 * out of the interface, because nothing on the client's path reads it.
 */
export const createSseStreamFactory = (opts: SseStreamFactoryOptions): LiveStreamFactory => ({
  open: (options) =>
    openSSEStream({
      serverUrl: opts.serverUrl,
      groupIds: options.groupIds,
      cursor: options.cursor,
      actorId: options.actorId,
      fetchImpl: opts.fetchImpl,
    }),
});
