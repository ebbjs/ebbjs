/**
 * The app's lifecycle as an interface the host supplies (#983).
 *
 * A mobile app is suspended and a browser tab is backgrounded. Neither event
 * stops the process politely: timers stop firing, the live stream dies quietly,
 * and the client learns about it only on the next reconnect attempt. That is
 * two bugs in one — writes sitting behind a debounce timer that will never run,
 * and a replica whose last unsaved Actions are lost with the process.
 *
 * #984 gave the core a `Platform` for the clocks and timers it reads; this is
 * the other half of the same seam: whether the app is running at all. The host
 * owns the source, because only the host knows how its platform reports it —
 * `visibilitychange` in a browser, `AppState` in React Native, neither in Node
 * — and #988 supplies those. Nothing here reads `window`, `document`,
 * `navigator` or `document.visibilityState`, so the interface constructs in a
 * bare Node process.
 */

/**
 * What the host tells the client about the app it runs in.
 *
 * Both pairs are reported rather than one, because they are not the same event
 * and a host may have only one of them: a mobile OS suspends a process (it will
 * not run again until it is resumed), a browser backgrounds a tab (it may keep
 * running, throttled). The client's answer to each is the same, so a host that
 * has only one of the two reports only that one.
 *
 * | event        | client action                                                                                                                                    | connection state                |
 * | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------- |
 * | `suspend`    | flush pending writes, persist the replica, close the live stream and park the reconnect loop — no timer armed, no attempt counted                  | `reconnecting`, gate held        |
 * | `background` | the same, for a host that only ever backgrounds                                                                                                   | `reconnecting`, gate held        |
 * | `resume`     | re-handshake, catch up the missed window, re-run the conflict sweep, reopen the stream, release the gate; the suspension spends no attempt budget | `live`, or `connecting` with no stream |
 * | `foreground` | the same, for a host that only ever backgrounds                                                                                                   | `live`, or `connecting` with no stream |
 * | `offline`    | hold the flush gate and close the stream; nothing is posted while there is no network, and nothing is retried while the app is away               | `reconnecting`, gate held        |
 * | `online`     | the same as `foreground`: re-handshake, catch up, reopen the stream, release the gate                                                             | `live`, or `connecting` with no stream |
 *
 * `reconnecting` rather than the machine's `offline` is deliberate: neither a
 * suspended process nor a dark radio is an unrecoverable error, and `offline`
 * is the state a host cannot leave without restarting. A held gate plus a wake
 * that re-runs the reconnect path is the reading that matches "timers and
 * streams cannot be trusted", and the transition is already in
 * `connection-state.ts`'s documented table: `live ─(app suspended /
 * backgrounded / offline)─▶ reconnecting`.
 */
export type AppLifecycleEvent =
  | "suspend"
  | "resume"
  | "foreground"
  | "background"
  | "online"
  | "offline";

/** The host's lifecycle source. `subscribe` returns an unsubscribe function. */
export interface AppLifecycle {
  subscribe(listener: (event: AppLifecycleEvent) => void): () => void;
}

/** What the client does for one event, supplied by the owning client. */
export interface LifecycleActions {
  /**
   * Record that the host reports the app as away. Called as the event
   * arrives, before the flush, because a wake can land while the flush and the
   * save are still outstanding and has to be able to drop the park.
   */
  park(): void;
  /**
   * Flush pending writes now, bypassing any debounce: a suspended process
   * will not run the debounce timer, so the outbox entry would outlive the
   * session it was written in.
   */
  flush(): Promise<unknown>;
  /** Save the replica record, awaited so a suspending host finishes the write. */
  persist(): Promise<void>;
  /** Whether the park still applies. Read after the awaits, never before. */
  stillParked(): boolean;
  /** Stop the live stream and park the reconnecting loop. Idempotent. */
  sleep(): void;
  /**
   * Record the wake and run the reconnect path from the computed resume
   * cursor. `handshake` re-runs the membership refresh when a handshake has
   * already happened.
   */
  wake(options: WakeOptions): void;
}

/** What a wake is allowed to change beyond reconnecting. */
export interface WakeOptions {
  readonly handshake: boolean;
}

/**
 * Map one lifecycle event onto the client's answer.
 *
 * The park is recorded and then re-read, never decided once: `park()` runs as
 * the event arrives, and whether to sleep is asked again after the flush and
 * the save settle. A `resume` or an `online` can land inside that chain, and a
 * park that took effect anyway would strand the flush gate until the host
 * reported another transition it has no reason to report.
 *
 * The flush and the replica save are awaited before the stream closes, so a
 * host that freezes the process the moment the listener returns still keeps its
 * writes. A wake is not awaited: reopening the stream is a background activity
 * of the client's own, and the host's listener should not wait on it. A wake
 * that arrives with nothing recorded as parked is a no-op — a browser that
 * reports `visibilitychange` on a client that never parked would otherwise run
 * a catch-up and open a stream the app never asked for.
 */
export const applyLifecycleEvent = (
  event: AppLifecycleEvent,
  actions: LifecycleActions,
): Promise<void> => {
  switch (event) {
    case "suspend":
    case "background":
    case "offline":
      actions.park();
      return actions
        .flush()
        .then(actions.persist)
        .then(() => {
          if (actions.stillParked()) actions.sleep();
        });
    case "resume":
    case "foreground":
    case "online":
      actions.wake({ handshake: true });
      return Promise.resolve();
  }
};
