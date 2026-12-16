import { afterEach, describe, expect, it, vi } from "vitest";
import { makeHlc } from "@ebbjs/core";
import type { StorageAdapter } from "../types/storage-adapter";
import {
  buildDeleteAction,
  buildOutboxConflict,
  buildPatchAction,
  buildPutAction,
  HLC_BASE,
} from "./fixtures";

/** A promise the test settles by hand, so a gate is released rather than timed. */
const deferred = (): { readonly promise: Promise<void>; readonly resolve: () => void } => {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
};

/**
 * How long a test waits for something an unserialized adapter would do, so a
 * serialized one is not left waiting forever on it.
 */
const UNREACHABLE_WAIT_MS = 100;

const waitForUnreachable = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, UNREACHABLE_WAIT_MS));

export interface AdapterTestSuiteOptions {
  name: string;
  factory: () => Promise<StorageAdapter> | StorageAdapter;
}

/**
 * The adapter-level suite covers the composition: the wiring this adapter adds
 * on top of stores that already have their own suites. A store the adapter
 * exposes by reference (`entities`, `cursors`, `outbox`, `replica`) is covered
 * by its own suite and is not retested here.
 */
export const defineAdapterTests = ({ name, factory }: AdapterTestSuiteOptions): void => {
  describe(`${name} StorageAdapter`, () => {
    // A test that fails mid-way leaves its spy installed for the next one.
    afterEach(() => {
      vi.restoreAllMocks();
    });

    describe("actions.append", () => {
      it("stores action", async () => {
        const adapter = await factory();
        const action = buildPutAction();
        await adapter.actions.append(action);

        const actions = await adapter.actions.getAll();
        expect(actions).toEqual([action]);
      });

      it("writes the action's components durably before returning", async () => {
        const adapter = await factory();
        await adapter.actions.append(buildPutAction());

        expect(await adapter.entities.readComponent("todo_1", "todo/title")).toBeDefined();
        expect(await adapter.entities.rowMeta("todo_1")).toMatchObject({
          id: "todo_1",
          model: "todo",
        });
      });

      it("advances appliedPosition to the appended entry's position", async () => {
        const adapter = await factory();
        expect(await adapter.entities.appliedPosition()).toBe(0);

        await adapter.actions.append(buildPutAction());
        expect(await adapter.entities.appliedPosition()).toBe(1);

        await adapter.actions.append(buildPatchAction());
        expect(await adapter.entities.appliedPosition()).toBe(2);
      });

      it("repairs a re-delivered action when the first component write failed", async () => {
        const adapter = await factory();
        const action = buildPutAction();
        const write = vi
          .spyOn(adapter.entities, "writeComponents")
          .mockRejectedValueOnce(new Error("write failed"));

        await expect(adapter.actions.append(action)).rejects.toThrow("write failed");
        write.mockRestore();
        expect(await adapter.entities.appliedPosition()).toBe(0);
        expect(await adapter.entities.readComponent("todo_1", "todo/title")).toBeUndefined();

        await adapter.actions.append(action);

        expect(await adapter.entities.appliedPosition()).toBe(1);
        expect(await adapter.entities.readComponent("todo_1", "todo/title")).toMatchObject({
          value: "Hello",
          update_id: "u_1_title",
        });
        expect(await adapter.entities.rowMeta("todo_1")).not.toBeNull();
      });

      it("repairs an older unapplied append before advancing past a later action", async () => {
        const adapter = await factory();
        const write = vi
          .spyOn(adapter.entities, "writeComponents")
          .mockRejectedValueOnce(new Error("write failed"));

        await expect(adapter.actions.append(buildPutAction())).rejects.toThrow("write failed");
        write.mockRestore();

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

      it("writes only newly-added Updates for an already-applied Action", async () => {
        const adapter = await factory();
        const put = buildPutAction();
        await adapter.actions.append(put);
        const patch = buildPatchAction();

        await adapter.actions.append({
          ...put,
          updates: [...put.updates, ...patch.updates],
        });

        expect(await adapter.entities.appliedPosition()).toBe(1);
        expect(await adapter.entities.readComponent("todo_1", "todo/title")).toMatchObject({
          value: "Updated",
          update_id: "u_2_title",
        });
      });

      it("stamps written components from the append versionOf option", async () => {
        const adapter = await factory();
        await adapter.actions.append(buildPutAction(), {
          versionOf: (component) => (component === "todo/title" ? 3 : 1),
        });
        expect((await adapter.entities.rowMeta("todo_1"))?.versions).toEqual({
          "todo/title": 3,
        });

        // Absent options leave the stamps alone.
        await adapter.actions.append(buildPatchAction());
        expect((await adapter.entities.rowMeta("todo_1"))?.versions).toEqual({
          "todo/title": 3,
        });
      });
    });

    describe("entities.get", () => {
      it("composes the eagerly written row without replaying the log", async () => {
        const adapter = await factory();
        await adapter.actions.append(buildPutAction());

        const entity = await adapter.entities.get("todo_1");
        expect(entity).not.toBe(null);
        expect(entity!.id).toBe("todo_1");
        expect(entity!.model).toBe("todo");
      });

      it("does not read the action log on get", async () => {
        const adapter = await factory();
        await adapter.actions.append(buildPutAction());
        const getForEntity = vi.spyOn(adapter.actions, "getForEntity");

        const entity = await adapter.entities.get("todo_1");
        expect(entity).not.toBe(null);
        expect(getForEntity).not.toHaveBeenCalled();
        getForEntity.mockRestore();
      });
    });

    describe("reset", () => {
      it("clears the log, the entities, the applied position, and every group cursor", async () => {
        const adapter = await factory();
        await adapter.actions.append(buildPutAction());
        await adapter.entities.get("todo_1");
        await adapter.actions.append(buildPatchAction());
        await adapter.cursors.set("group_1", 100);
        await adapter.cursors.setRecord("group_2", { seed: { group_id: "group_2", w: 3 } });
        expect(await adapter.entities.appliedPosition()).toBe(2);

        await adapter.reset();

        expect(await adapter.actions.getAll()).toEqual([]);
        expect(await adapter.entities.appliedPosition()).toBe(0);
        expect(await adapter.entities.get("todo_1")).toBe(null);
        expect((await adapter.cursors.records()).size).toBe(0);
      });
    });

    describe("actions.appendMany", () => {
      it("appends a page and advances appliedPosition to the last position", async () => {
        const adapter = await factory();
        const entries = await adapter.actions.appendMany([buildPutAction(), buildPatchAction()]);

        expect(entries.map((entry) => entry.position)).toEqual([1, 2]);
        expect(await adapter.entities.appliedPosition()).toBe(2);
        expect((await adapter.entities.get("todo_1"))?.data.fields.title).toBeDefined();
      });

      it("writes the page's components and applied position durably", async () => {
        const adapter = await factory();
        await adapter.actions.appendMany([buildPutAction(), buildPatchAction()]);

        expect(await adapter.entities.readComponent("todo_1", "todo/title")).toEqual({
          value: "Updated",
          update_id: "u_2_title",
          hlc: expect.any(String),
        });
        expect(await adapter.entities.appliedPosition()).toBe(2);
      });

      it("repairs a re-delivered page when its first component write failed", async () => {
        const adapter = await factory();
        const actions = [buildPutAction(), buildPatchAction()];
        const write = vi
          .spyOn(adapter.entities, "writeComponents")
          .mockRejectedValueOnce(new Error("write failed"));

        await expect(adapter.actions.appendMany(actions)).rejects.toThrow("write failed");
        write.mockRestore();
        expect(await adapter.entities.appliedPosition()).toBe(0);

        await adapter.actions.appendMany(actions);

        expect(await adapter.entities.appliedPosition()).toBe(2);
        expect(await adapter.entities.rowMeta("todo_1")).toMatchObject({ exists: true });
        expect(await adapter.entities.readComponent("todo_1", "todo/title")).toMatchObject({
          value: "Updated",
          update_id: "u_2_title",
        });
      });

      it("stamps written components from the appendMany versionOf option", async () => {
        const adapter = await factory();
        await adapter.actions.appendMany([buildPutAction(), buildPatchAction()], {
          versionOf: () => 5,
        });

        expect((await adapter.entities.rowMeta("todo_1"))?.versions).toEqual({
          "todo/title": 5,
        });
      });
    });

    describe("concurrent writes", () => {
      it("applies a held-back append before the one that queued behind it", async () => {
        const adapter = await factory();
        await adapter.actions.append(buildPutAction());

        const gate = deferred();
        // Settles when a *later* append's rows land. Unserialized, that happens
        // while the first append is still held; serialized, it cannot happen at
        // all and the bounded wait expires instead.
        const laterLanded = deferred();
        const writeThrough = adapter.entities.writeComponents.bind(adapter.entities);
        let calls = 0;
        const write = vi
          .spyOn(adapter.entities, "writeComponents")
          .mockImplementation(async (writes, options) => {
            calls += 1;
            const call = calls;
            if (call === 1) await gate.promise;
            await writeThrough(writes, options);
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
        // Both appends reached the store: if `createActions` ever read
        // `writeComponents` off the store instead of calling it, this seam
        // would go unobserved and the assertions above would be vacuous.
        expect(write).toHaveBeenCalledTimes(2);
        expect(await adapter.entities.appliedPosition()).toBe(3);
        expect((await adapter.entities.rowMeta("todo_1"))?.deleted_hlc).toBe(null);
        expect(await adapter.entities.readComponent("todo_1", "todo/title")).toEqual({
          value: "Updated",
          update_id: "u_2_title",
          hlc: makeHlc(HLC_BASE, 3),
        });
      });

      it("runs reset after the append already in flight, not through it", async () => {
        const adapter = await factory();

        const gate = deferred();
        const writeThrough = adapter.entities.writeComponents.bind(adapter.entities);
        const write = vi
          .spyOn(adapter.entities, "writeComponents")
          .mockImplementationOnce(async (writes, options) => {
            await gate.promise;
            await writeThrough(writes, options);
          });

        const appended = adapter.actions.append(buildPutAction());
        const resetting = adapter.reset();
        gate.resolve();
        await appended;
        await resetting;
        write.mockRestore();

        expect(await adapter.actions.lastPosition()).toBe(0);
        expect(await adapter.entities.appliedPosition()).toBe(0);
        expect(await adapter.entities.rowMeta("todo_1")).toBe(null);
      });

      // Not a #1063 regression: an unserialized adapter passes it too, because
      // the following append replays the failed entry from the watermark. It
      // guards the queue's rejection isolation (ADR 0010, decision 1).
      it("rejects one append without stalling the append queued behind it", async () => {
        const adapter = await factory();

        const gate = deferred();
        const write = vi
          .spyOn(adapter.entities, "writeComponents")
          .mockImplementationOnce(async () => {
            await gate.promise;
            throw new Error("write failed");
          });

        const failing = adapter.actions.append(buildPutAction());
        const following = adapter.actions.append(buildPatchAction());
        const rejected = expect(failing).rejects.toThrow("write failed");
        gate.resolve();
        await rejected;
        await following;
        write.mockRestore();

        expect(await adapter.entities.appliedPosition()).toBe(2);
        expect(await adapter.entities.readComponent("todo_1", "todo/title")).toMatchObject({
          value: "Updated",
          update_id: "u_2_title",
        });
      });
    });

    describe("readBase", () => {
      it("rebuilds the rows, watermark and log head with an empty tail when the store is current", async () => {
        const adapter = await factory();
        await adapter.actions.append(buildPutAction());
        const write = vi.spyOn(adapter.entities, "writeComponents");

        const base = await adapter.readBase({
          repair: {
            versionOf: () => 1,
            hlc: () => makeHlc(HLC_BASE, 5),
          },
        });

        expect(base.appliedPosition).toBe(1);
        expect(base.lastPosition).toBe(1);
        expect(base.rows).toBe(1);
        expect(base.entries.map((entry) => entry.id)).toEqual(["todo_1"]);
        expect(base.leafComponentsRead).toBe(1);
        expect(base.tail).toEqual([]);
        // An empty tail must not open a component write.
        expect(write).not.toHaveBeenCalled();
        write.mockRestore();
      });

      it("repairs a log ahead of the store when repair is given", async () => {
        const adapter = await factory();
        const write = vi
          .spyOn(adapter.entities, "writeComponents")
          .mockRejectedValue(new Error("write failed"));
        await expect(adapter.actions.append(buildPutAction())).rejects.toThrow("write failed");
        await expect(adapter.actions.append(buildPatchAction())).rejects.toThrow("write failed");
        write.mockRestore();
        expect(await adapter.entities.appliedPosition()).toBe(0);
        expect(await adapter.entities.rowMeta("todo_1")).toBe(null);

        const base = await adapter.readBase({
          repair: {
            versionOf: (component) => (component === "todo/title" ? 4 : undefined),
            hlc: () => makeHlc(HLC_BASE, 99),
          },
        });

        expect(base.appliedPosition).toBe(0);
        expect(base.lastPosition).toBe(2);
        expect(base.rows).toBe(0);
        expect(base.entries).toEqual([]);
        expect(base.tail.map((entry) => entry.position)).toEqual([1, 2]);
        expect(await adapter.entities.appliedPosition()).toBe(2);
        expect(await adapter.entities.readComponent("todo_1", "todo/title")).toMatchObject({
          value: "Updated",
        });
        expect((await adapter.entities.rowMeta("todo_1"))?.versions).toEqual({
          "todo/title": 4,
        });
      });

      it("reports the tail without landing it when repair is omitted", async () => {
        const adapter = await factory();
        const write = vi
          .spyOn(adapter.entities, "writeComponents")
          .mockRejectedValueOnce(new Error("write failed"));
        await expect(adapter.actions.append(buildPutAction())).rejects.toThrow("write failed");
        write.mockRestore();
        const spy = vi.spyOn(adapter.entities, "writeComponents");

        const base = await adapter.readBase();

        expect(base.appliedPosition).toBe(0);
        expect(base.rows).toBe(0);
        expect(base.tail).toHaveLength(1);
        expect(spy).not.toHaveBeenCalled();
        expect(await adapter.entities.appliedPosition()).toBe(0);
        expect(await adapter.entities.rowMeta("todo_1")).toBe(null);
        spy.mockRestore();
      });

      it("holds the base still against an append queued behind it", async () => {
        const adapter = await factory();
        await adapter.actions.append(buildPutAction());

        const started = deferred();
        const gate = deferred();
        const rebuildThrough = adapter.entities.rebuildRows.bind(adapter.entities);
        const rebuild = vi
          .spyOn(adapter.entities, "rebuildRows")
          .mockImplementationOnce(async (options) => {
            started.resolve();
            await gate.promise;
            return rebuildThrough(options);
          });
        let writeCalls = 0;
        const writeThrough = adapter.entities.writeComponents.bind(adapter.entities);
        const write = vi
          .spyOn(adapter.entities, "writeComponents")
          .mockImplementation(async (writes, options) => {
            writeCalls += 1;
            await writeThrough(writes, options);
          });

        const reading = adapter.readBase();
        await started.promise;
        const appended = adapter.actions.append(buildPatchAction());

        await waitForUnreachable();
        // The rebuild holds the queue member, so the append's rows cannot land
        // while the base is being observed.
        expect(writeCalls).toBe(0);

        gate.resolve();
        const base = await reading;
        await appended;

        expect(base.appliedPosition).toBe(1);
        expect(base.lastPosition).toBe(1);
        expect(base.rows).toBe(1);
        expect(base.entries.map((entry) => entry.id)).toEqual(["todo_1"]);
        expect(base.tail).toEqual([]);
        expect(writeCalls).toBe(1);
        expect(await adapter.entities.appliedPosition()).toBe(2);
        expect(await adapter.entities.readComponent("todo_1", "todo/title")).toMatchObject({
          value: "Updated",
        });
        rebuild.mockRestore();
        write.mockRestore();
      });

      it("holds an append queued behind a non-empty tail repair", async () => {
        const adapter = await factory();

        // Leave the log one entry ahead of the store so the base has a real tail.
        const failed = vi
          .spyOn(adapter.entities, "writeComponents")
          .mockRejectedValueOnce(new Error("write failed"));
        await expect(adapter.actions.append(buildPutAction())).rejects.toThrow("write failed");
        failed.mockRestore();

        const repairStarted = deferred();
        const gate = deferred();
        const writeThrough = adapter.entities.writeComponents.bind(adapter.entities);
        let repairHeld = false;
        const write = vi
          .spyOn(adapter.entities, "writeComponents")
          .mockImplementation(async (writes, options) => {
            if (!repairHeld) {
              repairHeld = true;
              repairStarted.resolve();
              await gate.promise;
            }
            await writeThrough(writes, options);
          });

        const reading = adapter.readBase({
          repair: { versionOf: () => 1, hlc: () => makeHlc(HLC_BASE, 9) },
        });
        await repairStarted.promise;
        const appended = adapter.actions.append(buildPatchAction());

        await waitForUnreachable();
        // The repair holds the queue member, so neither the append's log entry
        // nor its rows can land before the tail is written.
        expect(repairHeld).toBe(true);
        expect(write).toHaveBeenCalledTimes(1);
        expect(await adapter.actions.lastPosition()).toBe(1);
        expect(await adapter.entities.appliedPosition()).toBe(0);

        gate.resolve();
        const base = await reading;
        await appended;

        expect(base.appliedPosition).toBe(0);
        expect(base.lastPosition).toBe(1);
        expect(base.tail.map((entry) => entry.position)).toEqual([1]);
        expect(write).toHaveBeenCalledTimes(2);
        expect(await adapter.actions.lastPosition()).toBe(2);
        expect(await adapter.entities.appliedPosition()).toBe(2);
        expect(await adapter.entities.readComponent("todo_1", "todo/title")).toMatchObject({
          value: "Updated",
        });
        write.mockRestore();
      });
    });

    describe("outbox conflicts", () => {
      it("stores a conflicted entry and keeps it across a reset", async () => {
        const adapter = await factory();
        const entry = {
          action: buildPutAction(),
          status: "conflicted" as const,
          enqueuedAtHlc: makeHlc(1),
          basedOnGsn: 0,
          conflict: buildOutboxConflict(),
        };
        await adapter.outbox.put(entry);

        await adapter.reset();

        expect(await adapter.outbox.get("a_1")).toEqual(entry);
      });
    });
  });
};
