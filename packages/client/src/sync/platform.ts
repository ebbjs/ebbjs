/**
 * Host defaults: the dev flag, the clocks, and the timers the core reads
 * through, so a host without a browser's or Node's globals supplies its own
 * (#988) and nothing else on the client's core path reads `process`,
 * `performance`, or a host timer directly.
 */

/**
 * Options a caller may pass when arming a timer.
 */
export interface TimerOptions {
  /**
   * Whether the host must stay alive while this timer is armed.
   *
   * Absent or `false` marks a background timer — a diagnostic, a retention
   * sweep, a presence debounce, a flush retry, a replica save — which must
   * never be the reason an idle Node process stays up, so the default Node
   * implementation unrefs its handle. `true` marks a timer the host is waiting
   * on, so the default implementation refs it; the reconnect wait is the one
   * such timer. A host with no ref concept ignores the flag.
   */
  readonly keepAlive?: boolean;
}

/**
 * The host timers the core arms. Plain timers only — no queue and no scheduling
 * policy — so a host's implementation is normally a thin wrapper around its own
 * `setTimeout` / `setInterval`.
 *
 * The armed handle is opaque: Node hands back a `Timeout`, a browser and React
 * Native a number, and the core only ever hands one back to the same `Timers`
 * that armed it. Naming a concrete handle type here would force every other
 * host to forge one.
 */
export interface Timers {
  setTimeout(callback: () => void, delayMs: number, options?: TimerOptions): unknown;
  clearTimeout(handle: unknown): void;
  setInterval(callback: () => void, intervalMs: number): unknown;
  clearInterval(handle: unknown): void;
}

/**
 * What the core needs to know about the host it runs on.
 *
 * `now` is the wall clock a timestamp is stamped from — `lastSyncedAt`, a
 * presence receive time. `monotonicNow` measures a duration, so a wall-clock
 * jump or a device sleeping mid-call cannot make one negative.
 */
export interface Platform {
  /** Whether this is a development host, where diagnostics are worth paying for. */
  readonly dev: boolean;
  readonly timers: Timers;
  readonly now: () => number;
  readonly monotonicNow: () => number;
}

/**
 * A pending runtime diagnostic or retention timer must never be the reason a
 * Node process stays alive. Browsers return a number and have nothing to unref.
 */
const unref = (handle: unknown): void => {
  if (handle === null || typeof handle !== "object" || !("unref" in handle)) return;
  const maybe = handle as { unref?: unknown };
  if (typeof maybe.unref === "function") maybe.unref.call(handle);
};

/** The handle `clearTimeout` / `clearInterval` want back on this host. */
type HostHandle = ReturnType<typeof setTimeout>;

/**
 * The host's timers, with every armed handle unref'd where the host allows it.
 * Unref'ing here rather than at each call site is what keeps a host that
 * supplies its own timers from having to know about Node at all. Only a
 * `keepAlive` handle stays ref'd, because the host is waiting on it.
 */
const hostTimers: Timers = {
  setTimeout: (callback, delayMs, options) => {
    const handle = setTimeout(callback, delayMs);
    if (options?.keepAlive === true) return handle;
    unref(handle);
    return handle;
  },
  clearTimeout: (handle) => clearTimeout(handle as HostHandle),
  setInterval: (callback, intervalMs) => {
    const handle = setInterval(callback, intervalMs);
    unref(handle);
    return handle;
  },
  clearInterval: (handle) => clearInterval(handle as HostHandle),
};

/**
 * A dev-only diagnostic must not run in a production build, and the gate has to
 * be provably inert there. A bundler folds the whole expression when it defines
 * `process.env.NODE_ENV`, so this shape — absent `process` first, the flag
 * second — folds to `false` outright and leaves no `typeof process` behind. The
 * order is what makes the un-folded form safe too: a browser bundle carries no
 * `process` at all, so it reads as production rather than as "no flag, so
 * development".
 *
 * `env` is optional because a probe that exists is not a probe that is whole:
 * some bundlers and test harnesses define a bare `process = {}`, and reading
 * `env.NODE_ENV` off it would throw a `TypeError` while the client is being
 * constructed. With the chain a bare shim answers "no flag" and runs the
 * watchdog as it would in any other development host. The chain is free in a
 * production build: the bundler still matches the defined member expression.
 *
 * This is the one place the client's core reads `process.env`; the benchmark
 * harness under `src/benchmark` is Node-only tooling that never ships.
 */
const devHost = (): boolean =>
  typeof process === "undefined" ? false : process.env?.NODE_ENV !== "production";

/** `performance.now` where the host has it, else the wall clock. */
const monotonicNow = (): number =>
  typeof performance === "undefined" || typeof performance.now !== "function"
    ? Date.now()
    : performance.now();

/** The web and Node default: system timers, `Date.now`, and the build's dev flag. */
export const defaultPlatform = (): Platform => ({
  dev: devHost(),
  timers: hostTimers,
  // Late-bound like `monotonicNow`: a clock installed after this platform was
  // built must still be the one read.
  now: () => Date.now(),
  monotonicNow,
});
