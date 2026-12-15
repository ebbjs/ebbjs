import { describe, expect, it } from "vitest";
import { buildPatchAction, buildPutAction } from "../testing/fixtures";
import {
  defineEntityStoreTests,
  type EntityStoreTestSuiteHarness,
} from "../testing/entity-store.test-suite";
import { createIndexedDBActionLog } from "./action-log.indexeddb";
import { createIndexedDBDirtyTracker } from "./dirty-tracker.indexeddb";
import { createIndexedDBEntityStore } from "./entity-store.indexeddb";
import { openTestDb } from "./test-db";

defineEntityStoreTests({
  name: "IndexedDB",
  factory: async (): Promise<EntityStoreTestSuiteHarness> => {
    const db = await openTestDb("entity-store");
    const actionLog = createIndexedDBActionLog(db);
    const dirtyTracker = createIndexedDBDirtyTracker(db);
    const entityStore = createIndexedDBEntityStore(db, actionLog, dirtyTracker);
    return { actionLog, dirtyTracker, entityStore };
  },
});

describe("IndexedDB EntityStore storage shape", () => {
  const harness = async () => {
    const db = await openTestDb("entity-store-components");
    const actionLog = createIndexedDBActionLog(db);
    const dirtyTracker = createIndexedDBDirtyTracker(db);
    return {
      db,
      actionLog,
      dirtyTracker,
      entityStore: createIndexedDBEntityStore(db, actionLog, dirtyTracker),
    };
  };

  it("stores one row envelope and one record per component, read without materializing", async () => {
    const { db, actionLog, dirtyTracker, entityStore } = await harness();
    await actionLog.append(buildPutAction());
    await dirtyTracker.mark("todo_1", "todo");

    // A component read is read-only: the dirty row is not materialized and the
    // row store is still empty.
    expect(await entityStore.readComponent("todo_1", "todo/title")).toBeUndefined();
    expect(await db.get("rows", "todo_1")).toBeUndefined();

    const row = await entityStore.get("todo_1");
    expect(row).not.toBeNull();
    expect(row).not.toHaveProperty("components");
    const stored = await db.get("rows", "todo_1");
    expect(stored).toMatchObject({ id: "todo_1", model: "todo", exists: true });
    const readComponents = db.transaction("components", "readonly");
    const components = await readComponents.store.getAll(
      IDBKeyRange.bound(["todo_1"], ["todo_1", []]),
    );
    await readComponents.done;
    expect(components.map((record) => record.component)).toEqual(["todo/title"]);
    expect(await db.getAllKeysFromIndex("components", "component", "todo/title")).toEqual([
      ["todo_1", "todo/title"],
    ]);
    expect(await entityStore.idsByModel("todo")).toEqual(["todo_1"]);
    expect(await entityStore.componentsOf("todo_1")).toEqual(["todo/title"]);
  });

  it("writeComponent touches only the component it names", async () => {
    const { db, entityStore } = await harness();
    const put = buildPutAction();
    await entityStore.writeComponents(
      put.updates.map((update) => ({ update, gsn: put.gsn, hlc: put.hlc })),
    );
    const patch = buildPatchAction();
    await entityStore.writeComponents(
      patch.updates.map((update) => ({ update, gsn: patch.gsn, hlc: patch.hlc })),
    );

    const readComponents = db.transaction("components", "readonly");
    const components = await readComponents.store.getAll(
      IDBKeyRange.bound(["todo_1"], ["todo_1", []]),
    );
    await readComponents.done;
    expect(components.map((record) => record.component)).toEqual(["todo/title"]);
  });
});
