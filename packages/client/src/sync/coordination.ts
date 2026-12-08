/**
 * Who writes this local store (#985, ADR 0003).
 *
 * ADR 0003 gives each local store one writer: it owns the live stream, applies
 * Actions and writes the stored rows and indexes, and every other instance
 * reads through it. This is the seam that decides which instance that is.
 *
 * A host with one instance is always the writer, and that is a constant rather
 * than a decision (ADR 0003 point 3). `createSinglePeerCoordination` says so
 * without asking anyone, so a mobile app, a Node process and a single-tab web
 * app pay nothing for an election they cannot lose. A host that shares one
 * store across instances — the browser, where every tab points at the same
 * IndexedDB — supplies an election instead (ADR 0003 point 4), and
 * `coordination-web.ts` is the browser's.
 *
 * Nothing here reads a host global, arms a timer, or asks the host anything:
 * the browser APIs belong to the module that elects, and the default is a
 * value.
 */

/**
 * Who writes this local store (ADR 0003).
 *
 * One instance per local store owns the stream and applies Actions; every other
 * instance reads through it. This is the seam that decides which one that is.
 */
export interface StoreCoordination {
  /**
   * Ask to be this store's writer. Resolves `true` if the claim was granted and
   * `false` if a peer holds it — in which case this instance is a reader, and
   * `onChange` tells it when it is promoted. Calling `claim()` again while
   * already the writer resolves `true` and changes nothing.
   */
  claim(): Promise<boolean>;
  /** Give up the claim if this instance holds one. Idempotent. */
  release(): void;
  /** Whether this instance is the writer right now. */
  active(): boolean;
  /**
   * Fires on every change to `active()`, and once immediately with the current
   * value (`ConnectionStateMachine.onChange` sets that precedent). Returns an
   * unsubscribe.
   */
  onChange(listener: (active: boolean) => void): () => void;
}

/**
 * The `active` flag and its listeners, which every implementation shares.
 *
 * Written once so "notify on change, and once on subscribe" cannot differ
 * between the default and an election.
 */
export interface CoordinationState {
  /** Whether this instance is the writer right now. */
  active(): boolean;
  /** Set the flag, notifying listeners only where it actually changed. */
  set(granted: boolean): void;
  onChange(listener: (active: boolean) => void): () => void;
}

/** The shared flag and listener set, starting from `initial`. */
export const createCoordinationState = (initial: boolean): CoordinationState => {
  let active = initial;
  const listeners = new Set<(active: boolean) => void>();
  return {
    active: () => active,
    set: (granted) => {
      if (granted === active) return;
      active = granted;
      for (const listener of listeners) {
        try {
          listener(granted);
        } catch (err) {
          // One misbehaving listener must not decide who writes the store.
          // eslint-disable-next-line no-console
          console.error("[coordination] listener error:", err);
        }
      }
    },
    onChange: (listener) => {
      listeners.add(listener);
      // Deferred one microtask, as `ConnectionStateMachine.onChange` is: the
      // client subscribes from its own constructor, and a listener that ran
      // there would re-enter a half-built client.
      queueMicrotask(() => {
        if (!listeners.has(listener)) return;
        try {
          listener(active);
        } catch (err) {
          // eslint-disable-next-line no-console
          console.error("[coordination] listener error:", err);
        }
      });
      return () => {
        listeners.delete(listener);
      };
    },
  };
};

/**
 * The single-peer default: this instance is the writer, always.
 *
 * This is the constant ADR 0003 point 3 asks for, not an election that happens
 * to be uncontested. A host with one instance has nothing to elect with and
 * nothing to ask, so `claim()` always succeeds, `release()` gives up nothing,
 * and two of them are both writers — which is what makes this the wrong
 * coordination for a host that shares its store, and the right one for every
 * host that does not.
 */
export const createSinglePeerCoordination = (): StoreCoordination => {
  const state = createCoordinationState(true);
  return {
    claim: () => Promise.resolve(true),
    release: () => {},
    active: state.active,
    onChange: state.onChange,
  };
};
