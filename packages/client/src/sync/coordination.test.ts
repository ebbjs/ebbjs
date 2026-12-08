/**
 * The core half of one-writer-per-store (#985, ADR 0003).
 *
 * Two things live here: the single-peer constant — the host that has nothing to
 * elect with, and the default every existing client gets — and the proof that
 * this file runs in a bare Node process with no browser globals. The web
 * election is `coordination-web.test.ts` and the handover through the real
 * client is `coordination-handover.test.ts`.
 */

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it, vi } from "vitest";

import {
  createCoordinationState,
  createSinglePeerCoordination,
  type StoreCoordination,
} from "./coordination";

/** Awaiting a claim the platform already answered, without the noise. */
const settled = async <T>(promise: Promise<T>): Promise<T> => promise;

describe("the single-peer default", () => {
  /**
   * ADR 0003 point 3: a host with one instance is always the writer, and that
   * is a constant rather than an election. Two of them are both writers, which
   * is what makes this the wrong coordination for a shared store and the right
   * one for every host that does not share one.
   */
  it("is the writer, never stops being the writer, and does not elect", async () => {
    const one: StoreCoordination = createSinglePeerCoordination();
    const two: StoreCoordination = createSinglePeerCoordination();

    await expect(settled(one.claim())).resolves.toBe(true);
    await expect(settled(two.claim())).resolves.toBe(true);
    expect(one.active()).toBe(true);
    expect(two.active()).toBe(true);

    one.release();
    expect(one.active()).toBe(true);
    await expect(settled(one.claim())).resolves.toBe(true);
  });

  it("fires once with `true` on subscribe and never again", async () => {
    const coordination = createSinglePeerCoordination();
    const seen: boolean[] = [];
    const off = coordination.onChange((active) => seen.push(active));
    await Promise.resolve();
    expect(seen).toEqual([true]);

    coordination.release();
    await Promise.resolve();
    expect(seen).toEqual([true]);

    off();
    await Promise.resolve();
    expect(seen).toEqual([true]);
  });
});

describe("the coordination state every mechanism shares", () => {
  /**
   * The listener contract is the state machine's, so it is pinned against the
   * shared implementation rather than against each mechanism's copy of it.
   */
  it("notifies only on a change and once on subscribe", async () => {
    const state = createCoordinationState(false);
    const seen: boolean[] = [];
    state.onChange((active) => seen.push(active));
    await Promise.resolve();
    expect(seen).toEqual([false]);

    state.set(false);
    await Promise.resolve();
    expect(seen).toEqual([false]);

    state.set(true);
    expect(state.active()).toBe(true);
    expect(seen).toEqual([false, true]);
  });

  /** One throwing listener must not decide who writes the store. */
  it("isolates a listener that throws", async () => {
    const state = createCoordinationState(false);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const seen: boolean[] = [];
    state.onChange(() => {
      throw new Error("listener");
    });
    state.onChange((active) => seen.push(active));
    await Promise.resolve();
    state.set(true);

    expect(seen).toEqual([false, true]);
    expect(error).toHaveBeenCalled();
    vi.restoreAllMocks();
  });
});

describe("core coordination in a bare Node process", () => {
  /**
   * A host with no browser at all: no `window`, no `document`, no `navigator`,
   * and timers this process hands to the client. Importing and constructing the
   * seam has to work there, because a mobile app and a Node process are the
   * hosts that never elect anything.
   */
  it("imports and builds a client with the injected platform and no globals", () => {
    const coordinationPath = fileURLToPath(new URL("./coordination.ts", import.meta.url));
    const clientPath = fileURLToPath(new URL("./client.ts", import.meta.url));
    const tsx = fileURLToPath(new URL("../../node_modules/.bin/tsx", import.meta.url));
    const script = [
      `(async () => {`,
      `  const absent = () =>`,
      `    typeof window === "undefined" &&`,
      `    typeof document === "undefined" &&`,
      `    typeof navigator === "undefined";`,
      `  delete globalThis.window;`,
      `  delete globalThis.document;`,
      `  delete globalThis.navigator;`,
      `  if (!absent()) throw new Error("a host global survived");`,
      `  const { createSinglePeerCoordination } = await import(${JSON.stringify(coordinationPath)});`,
      `  const { createClient } = await import(${JSON.stringify(clientPath)});`,
      `  const coordination = createSinglePeerCoordination();`,
      `  const platform = {`,
      `    dev: false,`,
      `    timers: {`,
      `      setTimeout: () => 0,`,
      `      clearTimeout: () => {},`,
      `      setInterval: () => 0,`,
      `      clearInterval: () => {},`,
      `    },`,
      `    now: () => 0,`,
      `    monotonicNow: () => 0,`,
      `  };`,
      `  const claimed = await coordination.claim();`,
      `  const client = createClient({`,
      `    serverUrl: "http://localhost:0",`,
      `    actorId: "actor_1",`,
      `    fetchImpl: async () => new Response("{}"),`,
      `    platform,`,
      `    coordination,`,
      `  });`,
      `  const still = absent();`,
      `  const state = client.state;`,
      `  client.close();`,
      `  console.log(JSON.stringify({ claimed, active: coordination.active(), state, still }));`,
      `})();`,
    ].join("\n");

    const child = spawnSync(tsx, ["--eval", script], { encoding: "utf8", timeout: 60_000 });

    expect(child.stderr).toBe("");
    expect(child.status).toBe(0);
    expect(JSON.parse(String(child.stdout).trim())).toEqual({
      claimed: true,
      active: true,
      state: "connecting",
      still: true,
    });
  }, 90_000);

  /**
   * The spawn above only proves the path it walked. The browser APIs belong to
   * the module that elects, so the scan is what catches a reference this host's
   * happy path happens not to touch.
   */
  it("names no browser global in the core coordination", () => {
    const source = readFileSync(new URL("./coordination.ts", import.meta.url), "utf8");
    const mentioned = ["window", "document", "navigator"].filter((name) =>
      new RegExp(`\\b${name}\\b`).test(source),
    );
    expect(mentioned).toEqual([]);
  });
});
