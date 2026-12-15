import { describe, expect, it } from "vitest";
import type { DirtyTracker } from "../types/dirty-tracker";

export interface DirtyTrackerTestSuiteOptions {
  name: string;
  factory: () => Promise<DirtyTracker> | DirtyTracker;
}

export const defineDirtyTrackerTests = ({ name, factory }: DirtyTrackerTestSuiteOptions): void => {
  describe(`${name} DirtyTracker`, () => {
    describe("mark", () => {
      it("marks an entity as dirty", async () => {
        const tracker = await factory();
        await tracker.mark("todo_1", "todo");
        const dirty = await tracker.isDirty("todo_1");
        expect(dirty).toBe(true);
      });

      it("can mark multiple entities", async () => {
        const tracker = await factory();
        await tracker.mark("todo_1", "todo");
        await tracker.mark("todo_2", "todo");
        expect(await tracker.isDirty("todo_1")).toBe(true);
        expect(await tracker.isDirty("todo_2")).toBe(true);
      });

      it("does not duplicate already marked entity", async () => {
        const tracker = await factory();
        await tracker.mark("todo_1", "todo");
        await tracker.mark("todo_1", "todo");
        const dirty = await tracker.getDirtyForModel("todo");
        expect(dirty).toHaveLength(1);
      });
    });

    describe("markMany", () => {
      it("marks a batch of entities and ignores repeats", async () => {
        const tracker = await factory();
        await tracker.markMany([
          { entityId: "todo_1", model: "todo" },
          { entityId: "todo_2", model: "todo" },
          { entityId: "todo_1", model: "todo" },
        ]);

        expect(await tracker.isDirty("todo_1")).toBe(true);
        expect(await tracker.isDirty("todo_2")).toBe(true);
        expect([...(await tracker.getDirtyForModel("todo"))].sort()).toEqual(["todo_1", "todo_2"]);
      });

      it("keeps the model an already marked entity was filed under", async () => {
        const tracker = await factory();
        await tracker.mark("todo_1", "todo");
        await tracker.markMany([
          { entityId: "todo_1", model: "other" },
          { entityId: "doc_1", model: "document" },
        ]);

        expect(await tracker.getDirtyForModel("todo")).toEqual(["todo_1"]);
        expect(await tracker.getDirtyForModel("other")).toEqual([]);
        expect(await tracker.getDirtyForModel("document")).toEqual(["doc_1"]);
      });

      it("is a no-op for an empty batch", async () => {
        const tracker = await factory();
        await tracker.markMany([]);
        expect(await tracker.getDirty()).toEqual([]);
      });
    });

    describe("isDirty", () => {
      it("returns false for unknown entity", async () => {
        const tracker = await factory();
        const dirty = await tracker.isDirty("unknown");
        expect(dirty).toBe(false);
      });
    });

    describe("getDirtyForModel", () => {
      it("returns all dirty entities of a type", async () => {
        const tracker = await factory();
        await tracker.mark("todo_1", "todo");
        await tracker.mark("todo_2", "todo");
        await tracker.mark("doc_1", "document");
        const dirty = await tracker.getDirtyForModel("todo");
        expect(dirty).toHaveLength(2);
        expect(dirty).toContain("todo_1");
        expect(dirty).toContain("todo_2");
      });

      it("returns empty array for unknown type", async () => {
        const tracker = await factory();
        const dirty = await tracker.getDirtyForModel("unknown");
        expect(dirty).toEqual([]);
      });
    });

    describe("getDirty", () => {
      it("returns every dirty entity whatever its model", async () => {
        const tracker = await factory();
        await tracker.mark("todo_1", "todo");
        await tracker.mark("page_1", "page");
        await tracker.mark("eg_1", "ebb");

        expect([...(await tracker.getDirty())].sort()).toEqual(["eg_1", "page_1", "todo_1"]);
      });

      it("returns empty when nothing is dirty", async () => {
        const tracker = await factory();
        expect(await tracker.getDirty()).toEqual([]);
      });
    });

    describe("clear", () => {
      it("clears dirty flag for entity", async () => {
        const tracker = await factory();
        await tracker.mark("todo_1", "todo");
        await tracker.clear("todo_1");
        expect(await tracker.isDirty("todo_1")).toBe(false);
      });

      it("removes entity from model index", async () => {
        const tracker = await factory();
        await tracker.mark("todo_1", "todo");
        await tracker.clear("todo_1");
        const dirty = await tracker.getDirtyForModel("todo");
        expect(dirty).toEqual([]);
      });

      it("does nothing for unknown entity", async () => {
        const tracker = await factory();
        await tracker.clear("unknown");
        expect(await tracker.isDirty("unknown")).toBe(false);
      });
    });

    describe("clearAll", () => {
      it("resets all dirty state", async () => {
        const tracker = await factory();
        await tracker.mark("todo_1", "todo");
        await tracker.mark("todo_2", "todo");
        await tracker.clearAll();
        expect(await tracker.isDirty("todo_1")).toBe(false);
        expect(await tracker.isDirty("todo_2")).toBe(false);
        expect(await tracker.getDirtyForModel("todo")).toEqual([]);
      });
    });
  });
};
