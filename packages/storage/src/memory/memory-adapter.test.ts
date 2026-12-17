import { afterEach, describe, expect, it, vi } from "vitest";
import { makeHlc } from "@ebbjs/core";
import { defineAdapterTests } from "../testing/adapter.test-suite";
import { HLC_BASE, buildDeleteAction, buildPatchAction, buildPutAction } from "../testing/fixtures";
import { createMemoryAdapter } from "./memory-adapter";

/** A promise the test settles by hand, so a gate is released rather than timed. */
const deferred = (): { readonly promise: Promise<void>; readonly resolve: () => void } => {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
};

/** How long a test waits for something an unserialized adapter would do. */
const UNREACHABLE_WAIT_MS = 100;

const waitForUnreachable = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, UNREACHABLE_WAIT_MS));

defineAdapterTests({
  name: "Memory",
  factory: () => createMemoryAdapter(),
});

describe("Memory adapter non-atomic append path", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("applies a held-back append before the one queued behind it", async () => {
    const adapter = createMemoryAdapter();
    await adapter.actions.append(buildPutAction());

    const gate = deferred();
    // Settles when a *later* append's rows land. Unserialized, that happens
    // while the first append is still held; serialized, it cannot happen.
    const laterLanded = deferred();
    const writeThrough = adapter.entities.writeComponents.bind(adapter.entities);
    let calls = 0;
    const write = vi
      .spyOn(adapter.entities, "writeComponents")
      .mockImplementation(async (...args) => {
        calls += 1;
        const call = calls;
        if (call === 1) await gate.promise;
        await writeThrough(...args);
        if (call === 2) laterLanded.resolve();
      });

    const deleted = adapter.actions.append(buildDeleteAction());
    const patched = adapter.actions.append(buildPatchAction(3));

    await Promise.race([laterLanded.promise, waitForUnreachable()]);
    const callsWhileHeld = calls;

    gate.resolve();
    await Promise.all([deleted, patched]);

    // The invariant, asserted rather than inferred from who wins the race:
    // while one append holds the store, no later append has written rows.
    expect(callsWhileHeld).toBe(1);
    expect(write).toHaveBeenCalledTimes(2);
    expect(await adapter.entities.appliedPosition()).toBe(3);
    expect((await adapter.entities.rowMeta("todo_1"))?.deleted_hlc).toBe(null);
    expect(await adapter.entities.readComponent("todo_1", "todo/title")).toEqual({
      value: "Updated",
      update_id: "u_2_title",
      hlc: makeHlc(HLC_BASE, 3),
    });
  });

  it("repairs an unapplied append before advancing past a later action", async () => {
    const adapter = createMemoryAdapter();
    const write = vi
      .spyOn(adapter.entities, "writeComponents")
      .mockRejectedValueOnce(new Error("write failed"));

    await expect(adapter.actions.append(buildPutAction())).rejects.toThrow("write failed");
    write.mockRestore();

    // The failed append left its log entry while the store stopped at 0.
    expect(await adapter.actions.lastPosition()).toBe(1);
    expect(await adapter.entities.appliedPosition()).toBe(0);

    await adapter.actions.append(buildPatchAction());

    expect(await adapter.entities.appliedPosition()).toBe(2);
    expect(await adapter.entities.rowMeta("todo_1")).toMatchObject({
      id: "todo_1",
      model: "todo",
      exists: true,
    });
    expect(await adapter.entities.readComponent("todo_1", "todo/title")).toMatchObject({
      value: "Updated",
      update_id: "u_2_title",
    });
  });

  it("rejects one append without stalling the append queued behind it", async () => {
    const adapter = createMemoryAdapter();
    vi.spyOn(adapter.entities, "writeComponents").mockRejectedValueOnce(new Error("write failed"));

    const failing = adapter.actions.append(buildPutAction());
    const following = adapter.actions.append(buildPatchAction());
    const rejected = expect(failing).rejects.toThrow("write failed");
    await rejected;
    await following;

    expect(await adapter.actions.lastPosition()).toBe(2);
    expect(await adapter.entities.appliedPosition()).toBe(2);
    expect(await adapter.entities.rowMeta("todo_1")).toMatchObject({ exists: true });
    expect(await adapter.entities.readComponent("todo_1", "todo/title")).toMatchObject({
      value: "Updated",
      update_id: "u_2_title",
    });
  });

  it("readBase repairs a tail left by a failed append", async () => {
    const adapter = createMemoryAdapter();
    vi.spyOn(adapter.entities, "writeComponents").mockRejectedValueOnce(new Error("write failed"));
    await expect(adapter.actions.append(buildPutAction())).rejects.toThrow("write failed");
    vi.restoreAllMocks();

    expect(await adapter.actions.lastPosition()).toBe(1);
    expect(await adapter.entities.appliedPosition()).toBe(0);

    const base = await adapter.readBase({
      repair: {
        versionOf: (component) => (component === "todo/title" ? 4 : undefined),
        hlc: () => makeHlc(HLC_BASE, 9),
      },
    });

    expect(base.appliedPosition).toBe(0);
    expect(base.lastPosition).toBe(1);
    expect(base.tail.map((entry) => entry.position)).toEqual([1]);
    expect(await adapter.entities.appliedPosition()).toBe(1);
    expect(await adapter.entities.readComponent("todo_1", "todo/title")).toMatchObject({
      value: "Hello",
    });
  });
});
