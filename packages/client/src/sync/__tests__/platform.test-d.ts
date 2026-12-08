/**
 * The timer seam's handle type (#984), checked by `tsc --noEmit`.
 *
 * A browser, a worker and React Native all return a number from `setTimeout`.
 * The seam's handle is opaque (`unknown`), so such a host satisfies `Timers` as
 * written and needs no cast at either end; naming the handle as Node's
 * `Timeout` would have forced every one of them to forge one.
 */

import { describe, expectTypeOf, it } from "vitest";

import { defaultPlatform, type Platform, type Timers } from "../platform";

const browserTimers: Timers = {
  setTimeout: (_callback, _delayMs) => 1,
  clearTimeout: (handle: number) => {
    void handle;
  },
  setInterval: (_callback, _intervalMs) => 2,
  clearInterval: (handle: number) => {
    void handle;
  },
};

describe("the timer seam's handle type", () => {
  it("accepts a host whose timer handles are numbers", () => {
    const platform: Platform = {
      dev: false,
      timers: browserTimers,
      now: () => 0,
      monotonicNow: () => 0,
    };

    expectTypeOf(platform.timers).toMatchTypeOf<Timers>();
    expectTypeOf(platform.timers.setTimeout(() => {}, 1)).toEqualTypeOf<unknown>();
  });

  it("takes `keepAlive` as an optional third argument", () => {
    defaultPlatform().timers.setTimeout(() => {}, 1, { keepAlive: true });
    defaultPlatform().timers.setTimeout(() => {}, 1);
    defaultPlatform().timers.setTimeout(() => {}, 1, {});
  });
});
