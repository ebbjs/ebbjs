import { describe, expect, it, vi } from "vitest";
import { makeHlc } from "@ebbjs/core";
import type { StorageAdapter } from "../types/storage-adapter";
import { buildOutboxConflict, buildPatchAction, buildPutAction } from "./fixtures";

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
