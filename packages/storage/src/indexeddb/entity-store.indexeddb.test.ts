import { describe, expect, it } from "vitest";
import type { Action } from "@ebbjs/core";
import { buildPatchAction, buildPutAction } from "../testing/fixtures";
import {
  defineEntityStoreTests,
  type EntityStoreTestSuiteHarness,
} from "../testing/entity-store.test-suite";
import type { ComponentWrite } from "../types/entity-store";
import { createIndexedDBActionLog } from "./action-log.indexeddb";
import { createIndexedDBEntityStore } from "./entity-store.indexeddb";
import { openTestDb } from "./test-db";

const writesOf = (action: Action): ComponentWrite[] =>
  action.updates.map((update) => ({
    update,
    gsn: action.gsn,
    hlc: action.hlc ?? "",
  }));

defineEntityStoreTests({
  name: "IndexedDB",
  factory: async (): Promise<EntityStoreTestSuiteHarness> => {
    const db = await openTestDb("entity-store");
    const actionLog = createIndexedDBActionLog(db);
    const entityStore = createIndexedDBEntityStore(db);
    return { actionLog, entityStore };
  },
});

describe("IndexedDB EntityStore storage shape", () => {
  const harness = async () => {
    const db = await openTestDb("entity-store-components");
    const actionLog = createIndexedDBActionLog(db);
    return {
      db,
      actionLog,
      entityStore: createIndexedDBEntityStore(db),
    };
  };

  it("stores one row envelope and one record per component, never reading the log", async () => {
    const { db, actionLog, entityStore } = await harness();
    const put = buildPutAction();
    await actionLog.append(put);

    // The store is not derived from the log: a log-only row is absent from
    // every read.
    expect(await entityStore.readComponent("todo_1", "todo/title")).toBeUndefined();
    expect(await db.get("rows", "todo_1")).toBeUndefined();
    expect(await entityStore.get("todo_1")).toBeNull();

    await entityStore.writeComponents(writesOf(put));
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
    await entityStore.writeComponents(writesOf(buildPutAction()));
    await entityStore.writeComponents(writesOf(buildPatchAction()));

    const readComponents = db.transaction("components", "readonly");
    const components = await readComponents.store.getAll(
      IDBKeyRange.bound(["todo_1"], ["todo_1", []]),
    );
    await readComponents.done;
    expect(components.map((record) => record.component)).toEqual(["todo/title"]);
  });
});
