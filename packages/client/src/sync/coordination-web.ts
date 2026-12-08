/**
 * The web's election: one writer per local store across a browser's tabs
 * (#985, ADR 0003 point 4).
 *
 * Web Locks is the primary mechanism, because it is the one browser primitive
 * that gives exact mutual exclusion: `navigator.locks.request(name, { mode:
 * "exclusive", ifAvailable: true }, ...)` is granted to at most one tab, the
 * browser releases it when that tab closes, crashes or navigates away, and
 * nothing has to be renewed, clocked or reconciled. `ifAvailable` is the shape
 * `claim()` already has — granted now, or not at all.
 *
 * A reader stays queued on the same lock, so the browser's release *is* the
 * handover: the queued request's callback runs in a surviving tab, and
 * `onChange(true)` promotes it. No polling, no lease, no heartbeat.
 *
 * The fallback exists for the hosts that have no Web Locks — a browser old
 * enough to lack it, and any origin that is not a secure context, which
 * includes a phone pointed at a laptop's `http://192.168.…` during
 * development. It elects over `BroadcastChannel` with a lease renewed by the
 * injected timers and expired by the injected clock, and it gives up exactly
 * what the lock gave for free: exactness. Two tabs can both claim after a
 * lease expires, a backgrounded tab whose timers the browser throttled looks
 * dead to its peers, and a tab killed without `release()` holds the store for
 * one lease period. A host with no channel at all falls back to the
 * single-peer constant, because it has no way to see a peer to elect against.
 *
 * Every browser API is read inside the factory rather than at module scope, so
 * this module still imports — and tree-shakes — from `@ebbjs/client` in a host
 * that has none of them.
 */

import { createCoordinationState, type StoreCoordination } from "./coordination";
import type { Platform } from "./platform";

/** The store the election is held for, and the host's clock and timers. */
export interface WebStoreCoordinationOptions {
  /**
   * The identity of the local store, not of the origin: two clients on one
   * origin pointed at different servers (or at different apps) must not fight
   * over one lock, and two clients on the same server and app must share it.
   * `serverUrl` and `appId` are that pair, so a page that runs several clients
   * builds one key per pair.
   */
  readonly storeKey: string;
  /**
   * The host's timers and monotonic clock. Only the `BroadcastChannel`
   * fallback uses them; the Web Locks path arms nothing, which is much of why
   * it is the primary.
   */
  readonly platform: Platform;
}

/** The lease the channel fallback grants, and how often its owner renews it. */
const CHANNEL_LEASE_MS = 2_000;
const CHANNEL_RENEW_MS = 700;
/**
 * How long a claim listens for a peer before taking the lease. A live owner
 * answers inside this window; nothing answers when the owner is gone, which is
 * the case the window exists for.
 */
const CHANNEL_SETTLE_MS = 50;

/** The lock's name inside the origin. One per store, never one per origin. */
const lockNameFor = (storeKey: string): string => `ebbjs/writer/${storeKey}`;

/** The channel's name, which the fallback instances share per store. */
const channelNameFor = (storeKey: string): string => `ebbjs/writer/${storeKey}`;

/** A promise and the resolver that settles it. */
interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
}

const deferred = <T>(): Deferred<T> => {
  let settle: (value: T) => void = () => {};
  const promise = new Promise<T>((resolve) => {
    settle = resolve;
  });
  return { promise, resolve: (value) => settle(value) };
};

/** The one `LockManager` call the election makes. */
interface LockRequestor {
  request<T>(
    name: string,
    options: {
      readonly mode: "exclusive";
      readonly ifAvailable?: boolean;
      readonly signal?: AbortSignal;
    },
    callback: (lock: unknown) => T,
  ): Promise<T>;
}

/**
 * The origin's lock manager, read here rather than at module scope. A host
 * without `navigator`, or with a `navigator` that has no `locks`, answers
 * `null` and the caller falls back.
 */
const hostLocks = (): LockRequestor | null => {
  if (typeof navigator === "undefined") return null;
  const locks: unknown = navigator.locks;
  if (locks === null || typeof locks !== "object") return null;
  const request: unknown = (locks as { request?: unknown }).request;
  return typeof request === "function" ? (locks as LockRequestor) : null;
};

/** The election's mutable half: the flag, `claim()` and `release()`. */
interface Election {
  readonly state: ReturnType<typeof createCoordinationState>;
  /**
   * Ask once. Joins a claim already in flight rather than asking twice, so two
   * `claim()` calls cannot leave one tab holding two locks.
   */
  ask(): Promise<boolean>;
  release(): void;
}

/** The Web Locks election: exact, and free of clocks and timers. */
const createLockElection = (locks: LockRequestor, storeKey: string): Election => {
  const state = createCoordinationState(false);
  const name = lockNameFor(storeKey);
  /** Settling this promise is how the held lock is given back. */
  let giveBack: (() => void) | null = null;
  /** Aborts the claim in flight, if any. */
  let claiming: AbortController | null = null;
  /** Aborts the queued request that promotes this tab when the writer goes. */
  let queued: AbortController | null = null;
  let inFlight: Promise<boolean> | null = null;

  /** Take the lock: the callback returns a promise it settles in `release()`. */
  const hold = (): Promise<void> => {
    const released = deferred<void>();
    giveBack = () => released.resolve(undefined);
    return released.promise;
  };

  /**
   * A reader's queue on the lock the writer holds. This is the promotion: the
   * browser calls back only once the writer's lock is released, and the tab it
   * calls back in is the new writer.
   */
  const awaitPromotion = (): void => {
    if (queued !== null || state.active()) return;
    const controller = new AbortController();
    queued = controller;
    const forget = (): void => {
      if (queued === controller) queued = null;
    };
    void locks
      .request(name, { mode: "exclusive", signal: controller.signal }, (lock) => {
        forget();
        if (lock === null) return undefined;
        const released = hold();
        state.set(true);
        return released;
      })
      .then(forget, forget);
  };

  const attempt = (): Promise<boolean> => {
    if (state.active()) return Promise.resolve(true);
    if (inFlight !== null) return inFlight;
    // Asking is this tab's own claim, so a queue left over from an earlier ask
    // would only compete with it.
    queued?.abort();
    queued = null;
    const controller = new AbortController();
    claiming = controller;
    const answer = deferred<boolean>();
    let decided: boolean | null = null;
    const decide = (granted: boolean): void => {
      if (decided !== null) return;
      decided = granted;
      if (inFlight === answer.promise) inFlight = null;
      if (claiming === controller) claiming = null;
      answer.resolve(granted);
    };
    inFlight = answer.promise;
    const abandon = (): void => {
      decide(false);
    };
    void locks
      .request(
        name,
        { mode: "exclusive", ifAvailable: true, signal: controller.signal },
        (lock) => {
          if (lock === null) {
            // Refused: a peer holds the lock. Nothing was taken.
            decide(false);
            return undefined;
          }
          if (decided === false) {
            // The request settled before the callback ran — implementations
            // differ here — so the lock went to a tab that has already reported
            // itself a reader. Returning at once gives it straight back rather
            // than leaving a store held by nobody.
            return undefined;
          }
          const released = hold();
          state.set(true);
          decide(true);
          return released;
        },
      )
      .then(abandon, abandon);
    return answer.promise;
  };

  const release = (): void => {
    claiming?.abort();
    claiming = null;
    queued?.abort();
    queued = null;
    const give = giveBack;
    giveBack = null;
    give?.();
    state.set(false);
  };

  const ask = (): Promise<boolean> => {
    const answered = attempt();
    // Losing the claim is what makes this tab a reader, and a reader that wants
    // the store is a reader queued for it.
    const awaitPromotionOnRefusal = (granted: boolean): void => {
      if (!granted) awaitPromotion();
    };
    void answered.then(awaitPromotionOnRefusal, awaitPromotionOnRefusal);
    return answered;
  };

  return { state, ask, release };
};

/** What a fallback instance says to its peers on the shared channel. */
type ClaimMessage =
  | { readonly kind: "asking"; readonly from: string }
  | { readonly kind: "held"; readonly from: string }
  | { readonly kind: "yielded"; readonly from: string };

/** The slice of `BroadcastChannel` the fallback uses. */
interface ClaimChannel {
  postMessage(message: ClaimMessage): void;
  addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
  close(): void;
}

/** The origin's `BroadcastChannel`, read inside the factory and never at scope. */
const hostChannel = (name: string): ClaimChannel | null =>
  typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(name);

const isClaimMessage = (data: unknown): data is ClaimMessage => {
  if (data === null || typeof data !== "object") return false;
  const message = data as { kind?: unknown; from?: unknown };
  return (
    typeof message.from === "string" &&
    (message.kind === "asking" || message.kind === "held" || message.kind === "yielded")
  );
};

/**
 * A name that orders this instance against its peers, so two claims that each
 * heard nothing settle in the same direction on both sides instead of both
 * standing down.
 */
const selfName = (): string =>
  Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);

/**
 * The `BroadcastChannel` fallback: a lease its owner renews and its peers
 * expire locally.
 *
 * No timestamp crosses the channel. `monotonicNow` measures a duration from
 * one document's origin, so a peer's deadline would mean nothing to the tab
 * reading it; a peer stamps each heartbeat with its own clock instead, and
 * every tab measures "how long since I heard from the owner", which is the
 * same duration on any clock.
 */
const createChannelElection = (channel: ClaimChannel, platform: Platform): Election => {
  const state = createCoordinationState(false);
  const self = selfName();
  /** The instance this one believes holds the lease, and when it goes stale. */
  let owner: string | null = null;
  let ownerUntil = 0;
  let settleTimer: unknown = null;
  let renewTimer: unknown = null;
  let retryTimer: unknown = null;
  let pending: Promise<boolean> | null = null;
  let answerPending: Deferred<boolean> | null = null;

  const send = (message: ClaimMessage): void => {
    channel.postMessage(message);
  };

  const leaseIsLive = (): boolean => owner !== null && ownerUntil > platform.monotonicNow();

  const renew = (): void => {
    ownerUntil = platform.monotonicNow() + CHANNEL_LEASE_MS;
    send({ kind: "held", from: self });
  };

  const stopRenewing = (): void => {
    if (renewTimer === null) return;
    platform.timers.clearInterval(renewTimer);
    renewTimer = null;
  };

  const stopRetrying = (): void => {
    if (retryTimer === null) return;
    platform.timers.clearTimeout(retryTimer);
    retryTimer = null;
  };

  /**
   * Ask again once the lease this instance heard about runs out. The wait is
   * re-measured rather than trusted, because every heartbeat moves the
   * deadline and a stale one would have this tab asking into a live owner.
   */
  const retryWhenExpired = (): void => {
    if (retryTimer !== null || answerPending !== null) return;
    const wait = Math.max(0, ownerUntil - platform.monotonicNow());
    retryTimer = platform.timers.setTimeout(() => {
      retryTimer = null;
      if (leaseIsLive() && owner !== self) {
        retryWhenExpired();
        return;
      }
      owner = null;
      if (!state.active()) void ask();
    }, wait);
  };

  const grant = (): void => {
    owner = self;
    state.set(true);
    renew();
    stopRenewing();
    renewTimer = platform.timers.setInterval(renew, CHANNEL_RENEW_MS);
  };

  const stepDown = (): void => {
    stopRenewing();
    state.set(false);
  };

  const receive = (message: ClaimMessage): void => {
    if (message.from === self) return;
    switch (message.kind) {
      case "asking":
        // A live owner answers at once, so the asker does not have to wait out
        // its whole settle window to learn that the store is taken.
        if (state.active()) renew();
        return;
      case "held": {
        owner = message.from;
        ownerUntil = platform.monotonicNow() + CHANNEL_LEASE_MS;
        // Two claims that each heard nothing settle here: the lower name keeps
        // the lease, and the other stands down and waits for it to expire.
        if (state.active() && message.from < self) {
          stepDown();
          retryWhenExpired();
        }
        return;
      }
      case "yielded":
        if (owner !== message.from) return;
        owner = null;
        if (!state.active()) void ask();
        return;
    }
  };

  const ask = (): Promise<boolean> => {
    if (state.active()) return Promise.resolve(true);
    if (pending !== null) return pending;
    stopRetrying();
    const answer = deferred<boolean>();
    answerPending = answer;
    pending = answer.promise;
    const finish = (granted: boolean): void => {
      if (answerPending !== answer) return;
      answerPending = null;
      pending = null;
      answer.resolve(granted);
    };
    send({ kind: "asking", from: self });
    settleTimer = platform.timers.setTimeout(() => {
      settleTimer = null;
      // A peer answered inside the window: this instance is a reader, and it
      // asks again when the lease it heard about runs out.
      if (leaseIsLive() && owner !== self) {
        finish(false);
        retryWhenExpired();
        return;
      }
      grant();
      finish(true);
    }, CHANNEL_SETTLE_MS);
    return answer.promise;
  };

  const release = (): void => {
    if (settleTimer !== null) {
      platform.timers.clearTimeout(settleTimer);
      settleTimer = null;
    }
    stopRetrying();
    stopRenewing();
    const wasOwner = state.active();
    state.set(false);
    owner = null;
    if (answerPending !== null) {
      const refused = answerPending;
      answerPending = null;
      pending = null;
      refused.resolve(false);
    }
    if (wasOwner) send({ kind: "yielded", from: self });
  };

  channel.addEventListener("message", (event) => {
    if (isClaimMessage(event.data)) receive(event.data);
  });

  return { state, ask, release };
};

/**
 * Elect one writer for the local store identified by `storeKey`, over Web Locks
 * where the host has them and a broadcast lease where it does not.
 */
export const createWebStoreCoordination = (
  options: WebStoreCoordinationOptions,
): StoreCoordination => {
  const locks = hostLocks();
  const channel = locks === null ? hostChannel(channelNameFor(options.storeKey)) : null;
  const election =
    locks !== null
      ? createLockElection(locks, options.storeKey)
      : channel !== null
        ? createChannelElection(channel, options.platform)
        : null;
  if (election === null) {
    // No mechanism at all: a host that cannot see its peers is a host with one
    // instance as far as this seam can tell, and ADR 0003 point 3 says that one
    // is the writer.
    const state = createCoordinationState(true);
    return {
      claim: () => Promise.resolve(true),
      release: () => {},
      active: state.active,
      onChange: state.onChange,
    };
  }
  return {
    claim: election.ask,
    release: election.release,
    active: election.state.active,
    onChange: election.state.onChange,
  };
};
