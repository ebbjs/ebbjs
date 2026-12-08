---
"@ebbjs/client": minor
---

The app's lifecycle is passed in as an interface, so a suspended app no longer loses its writes.

A mobile app is suspended and a browser tab is backgrounded. Neither stops the process politely:
timers stop firing, the live stream dies quietly, and the client only notices on the next reconnect
attempt. A write still behind the flush debounce then never reaches the server, and the replica's
last unsaved Actions go with the process.

`createClient({ lifecycle })` now takes an `AppLifecycle` — a plain object with
`subscribe(listener)`, returning an unsubscribe function — and reports one of six events through it:
`suspend`, `resume`, `foreground`, `background`, `online`, `offline`. Both pairs are reported because
they are not the same event and a host may have only one: a mobile OS suspends a process, a browser
backgrounds a tab. The client's answer to each pair is the same, so a host reports the one it has. The
interface is a value, not a probe: nothing in it reads `window`, `document`, `navigator` or
`document.visibilityState`, and it constructs in a bare Node process. The web and React Native
implementations are #988's.

A suspend or a background flushes pending writes through the scheduler's `flushNow` rather than the
debounce — a suspended process will not run the debounce — then awaits `persistReplica()` and finally
parks: the live stream closes without being treated as a failure, no reconnect timer is armed and no
reconnect attempt is counted. An `offline` parks the same way and holds the flush gate, so nothing is
posted while there is no network and the entry stays durable and pending. A resume, foreground or
`online` re-runs the reconnect path rather than a second copy of it: `runSubscriptionLoop` and
`connectAndDrain` re-run the membership refresh, the catch-up for the missed window, the conflict
sweep, the cursor computation and the stream open, then release the gate. A factory that answers
`null` is handled the same way as any other reconnect — the catch-up runs and the client rests again.
Suspended time spends none of the reconnect attempt budget, because the park never calls the backoff.

A park is recorded when the event arrives and re-read after the flush and the save settle, never
decided before them: a resume or an `online` can land inside that chain, and a park that took effect
anyway would close the stream the wake had just reopened and hold the flush gate with no event left
to release it. A wake always releases the loop that already exists — a parked one, or one waiting out
its backoff, whose timer the park clears — so a subscription never ends up with two loops and two
open streams delivering every event twice.

The connection state machine's four states are unchanged, and its documented table gained the
lifecycle transitions. `offline` is deliberately not the machine's `offline` state: that one is the
unrecoverable error a host cannot leave without restarting, and a dark radio is not that. `suspend`,
`background` and `offline` transition to `reconnecting`, which the table already documented as
"subscription dropped"; a resume, foreground or network return from `reconnecting` goes to
`connecting` and on to `live`, so a wake does not need a state of its own.

With no `lifecycle` option nothing changes: no listener, no new timers, no extra transitions.
`applyLifecycleEvent`, `AppLifecycle`, `AppLifecycleEvent`, `LifecycleActions` and `WakeOptions` are
exported from `@ebbjs/client`.
