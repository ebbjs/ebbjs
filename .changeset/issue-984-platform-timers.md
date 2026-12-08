---
"@ebbjs/client": minor
---

The dev flag, the clock and the timers are parameters, so the core runs on a host that is not a browser.

The client's core reached for `process.env` to decide whether development-only diagnostics run, and for
`setTimeout` / `Date.now` / `performance.now` wherever it needed a timer, a timestamp or an elapsed time.
Neither exists in the shape React Native (or a worker, or a test harness) offers, so the host is now one
value the client resolves once and threads down.

`createClient({ platform })` takes a `Platform`: `dev` (whether the lease watchdog runs), `timers` (the
`setTimeout` / `clearTimeout` / `setInterval` / `clearInterval` pair the client arms everything through),
`now` (wall clock for timestamps like `lastSyncedAt` and flush latency), and `monotonicNow` (elapsed time for
hydration). `defaultPlatform()` is the web/Node host and what a client without one gets, so passing
nothing behaves exactly as before: same intervals, same flush cadence, same status transitions, same
watchdog messages.

The core modules take the seam directly — `createSubscriptionRegistry` gains `timers`, `now` and `dev`,
`createPresence` gains `timers` and `now`, and the flush scheduler's and the status controller's own
timer and clock options are now the shared `Timers` and clock functions — so the interfaces are not
duplicated per module.
`unref` now lives in the one default `Timers`, which is where it belongs: a host that supplies its own
timers is not asked to keep a Node process alive, and a pending diagnostic or retention timer still
cannot be the reason one stays up. The handle a host's timers return is opaque, so a browser or React
Native host whose `setTimeout` returns a number implements `Timers` without casting. The SSE reconnect
wait is the one timer armed with `{ keepAlive: true }`: it is the only work the client has while it
waits to resume a live subscription, so it must not let the host idle out. `presence/timers.ts` is gone
with the seam, as are the per-module timer interfaces it and the flush scheduler each declared.

The dev gate moved to `platform.ts` unchanged in form — `typeof process === "undefined" ? false :
process.env?.NODE_ENV !== "production"` — because a bundler folds that exact expression to `false` in a
production build, and because a browser bundle with no `process` has to read as production rather than as
"no flag, so development". `platform.ts` is the only non-test source file under `src/sync/` and
`src/presence/` that reads `process.env`, and a test pins that: every other module on the core path takes
the flag as a value. The reconnect delay, cadence and messages are unchanged, and every timer the client
arms besides the reconnect wait is still unref'd.
