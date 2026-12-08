---
"@ebbjs/client": minor
---

The live stream is passed in as an interface, so a host can supply its own feed or none at all.

`client.ts` imported `openSSEStream` and called it inside the connect loop, which hardcoded two
things a second implementation cannot change: where events come from, and whether this instance runs
a stream at all. `createClient({ stream })` now takes a `LiveStreamFactory` — `open(options)` returns
a `LiveStream` with `events()` and `close()`, once per connection attempt — and the client drains it
exactly as it drained the SSE stream. `StreamOpenOptions` carries the group set, the computed resume
cursor and the actor id; `LiveStream.events()` still yields `SSEEvent`, because this seam replaces the
transport and the decision to open, not the event vocabulary.

A factory that answers `null` is how an instance says it runs no stream, which is what the non-writer
in ADR 0004 is: it follows the writer's index feed (#986) and opens nothing of its own. Returning
`null` rather than a stream that never yields is deliberate — the client cannot then mistake "not my
feed" for "not connected yet". Such a client runs its catch-up, releases the flush gate at the
readiness checkpoint, and then rests: no live subscription, no reconnect timer, and no `live`
connection state. It stays fully usable for reads and writes.

`createSseStreamFactory({ serverUrl, fetchImpl })` is the default, so a client that passes no `stream`
option runs exactly today's path — same stream lifecycle, same reconnect and backoff, same flush
cadence, same status transitions, same presence reset on stream close. `openSSEStream` keeps its own
URL building, headers, error surfacing and `events()` / `close()` semantics, and its
`SSESubscription` satisfies `LiveStream` structurally; the `closed` promise it also carries stays out
of the interface, because nothing on the client's path reads it. `sse.ts` exports are unchanged.
