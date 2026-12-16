import { describe, expect, it } from "vitest";
import { openDB, type DBSchema, type IDBPDatabase } from "idb";
import type { Action } from "@ebbjs/core";
import { buildPatchAction, buildPutAction } from "../testing/fixtures";
import { createIndexedDBActionLog } from "./action-log.indexeddb";
import {
  ACTION_POSITION_SEQUENCE_ID,
  APPLIED_POSITION_SEQUENCE_ID,
  createEbbStores,
  EBB_SCHEMA_VERSION,
  type EbbDBSchema,
} from "./schema";

/**
 * The pre-v9 store sets, reproduced here so the reset test opens databases
 * shaped like the ones a shipped client carries. A v7 database has no append
 * order on `actions` and no `sequence` / `replica` / `replicaCursor`; the v8
 * additions are created only when the open targets v8.
 */
const LEGACY_SCHEMA_VERSION = 7;
const PRE_RESET_SCHEMA_VERSION = 8;
const PRE_COMPONENT_INDEX_SCHEMA_VERSION = 10;
const PRE_COMPONENT_HOLD_SCHEMA_VERSION = 11;
const PRE_SYSTEM_COMPONENT_SCHEMA_VERSION = 12;
const PRE_ROW_LIST_SCHEMA_VERSION = 17;
const PRE_COMPONENT_STORE_SCHEMA_VERSION = 18;
const PRE_DIRTY_TRACKER_SCHEMA_VERSION = 19;
const PRE_SNAPSHOT_REMOVAL_SCHEMA_VERSION = 20;
const PRE_OPTIMISTIC_MIRROR_SCHEMA_VERSION = 21;

interface LegacyStoredAction extends Action {
  subject_ids: readonly string[];
  position?: number;
}

interface LegacyDBSchema extends DBSchema {
  actions: {
    key: string;
    value: LegacyStoredAction;
    indexes: { subject_id: string; position: number };
  };
  entities: { key: string; value: unknown };
  relationships: { key: string; value: unknown };
  dirty: { key: string; value: unknown };
  cursors: { key: string; value: { groupId: string; cursor: number } };
  outbox: {
    key: string;
    value: {
      action: Action;
      status: "pending";
      enqueuedAtHlc: string;
      basedOnGsn: number;
    };
  };
  sequence: { key: string; value: { id: string; value: number } };
  replica: { key: [string, string]; value: unknown };
  replicaCursor: {
    key: string;
    value: { id: string; format: number; position: number; revision: number };
  };
  rows: { key: string; value: unknown };
  components: { key: [string, string]; value: unknown; indexes: { component: string } };
}

const createLegacyStores = (
  database: IDBPDatabase<LegacyDBSchema>,
  _oldVersion: number,
  newVersion: number | null,
): void => {
  const version = newVersion ?? 0;
  const actions = database.createObjectStore("actions", { keyPath: "id" });
  actions.createIndex("subject_id", "subject_ids", { multiEntry: true });
  if (version >= 8) actions.createIndex("position", "position");
  database.createObjectStore("entities", { keyPath: "id" });
  database.createObjectStore("relationships", { keyPath: "key" });
  database.createObjectStore("dirty", { keyPath: "entityId" });
  database.createObjectStore("cursors", { keyPath: "groupId" });
  database.createObjectStore("outbox", { keyPath: "action.id" });
  if (version >= 8) {
    database.createObjectStore("sequence", { keyPath: "id" });
    database.createObjectStore("replica", { keyPath: ["type", "id"] });
    database.createObjectStore("replicaCursor", { keyPath: "id" });
  }
  if (version >= 20) database.createObjectStore("rows", { keyPath: "id" });
  if (version >= 21) {
    const components = database.createObjectStore("components", {
      keyPath: ["id", "component"],
    });
    components.createIndex("component", "component");
  }
};

/** Every store the current version opens with. */
const CURRENT_STORES = [
  "actions",
  "rows",
  "components",
  "relationships",
  "cursors",
  "outbox",
  "sequence",
] as const;

/**
 * A reset database comes up with the full current store set, an empty action
 * log, no cursor or outbox rows, and the position counter at zero.
 */
const expectEmptyCurrentSchema = async (database: IDBPDatabase<EbbDBSchema>): Promise<void> => {
  const names = Array.from(database.objectStoreNames);
  expect(names.sort()).toEqual([...CURRENT_STORES].sort());

  // `sequence` holds only the zeroed append and applied-position counters;
  // every other store is empty.
  for (const store of CURRENT_STORES.filter((name) => name !== "sequence")) {
    expect(await database.count(store)).toBe(0);
  }

  const actions = database.transaction("actions", "readonly").store;
  expect(Array.from(actions.indexNames)).toEqual(
    expect.arrayContaining(["subject_id", "position"]),
  );

  const rows = database.transaction("rows", "readonly").store;
  expect(Array.from(rows.indexNames)).toEqual(expect.arrayContaining(["model"]));
  expect(rows.index("model").multiEntry).toBe(false);
  const components = database.transaction("components", "readonly").store;
  expect(Array.from(components.indexNames)).toEqual(expect.arrayContaining(["component"]));
  expect(components.index("component").multiEntry).toBe(false);

  expect(await database.get("sequence", ACTION_POSITION_SEQUENCE_ID)).toEqual({
    id: ACTION_POSITION_SEQUENCE_ID,
    value: 0,
  });
  expect(await database.get("sequence", APPLIED_POSITION_SEQUENCE_ID)).toEqual({
    id: APPLIED_POSITION_SEQUENCE_ID,
    value: 0,
  });
};

let counter = 0;
const legacyDbName = (): string => `ebb-migration-${Date.now()}-${++counter}`;

describe("IndexedDB v7/v8 → v9 reset", () => {
  it("discards a v7 database instead of half-reading the new cell format", async () => {
    const dbName = legacyDbName();
    const action = buildPutAction();
    const second = buildPatchAction();
    const outboxEntry = {
      action,
      status: "pending" as const,
      enqueuedAtHlc: action.hlc,
      basedOnGsn: 0,
    };

    const legacy = await openDB<LegacyDBSchema>(dbName, LEGACY_SCHEMA_VERSION, {
      upgrade: createLegacyStores,
    });
    await legacy.put("actions", { ...action, subject_ids: ["todo_1"] });
    await legacy.put("actions", { ...second, subject_ids: ["todo_1"] });
    await legacy.put("cursors", { groupId: "group_1", cursor: 42 });
    await legacy.put("outbox", outboxEntry);
    expect(await legacy.count("actions")).toBe(2);
    legacy.close();

    const upgraded = await openDB<EbbDBSchema>(dbName, EBB_SCHEMA_VERSION, {
      upgrade: createEbbStores,
    });

    await expectEmptyCurrentSchema(upgraded);
    expect(await upgraded.get("actions", action.id)).toBeUndefined();
    expect(await upgraded.get("actions", second.id)).toBeUndefined();
    expect(await upgraded.get("cursors", "group_1")).toBeUndefined();
    expect(await upgraded.get("outbox", action.id)).toBeUndefined();

    const log = createIndexedDBActionLog(upgraded);
    expect(await log.readTail(0)).toEqual([]);
    expect(await log.lastPosition()).toBe(0);
  });

  it("also discards a v8 database", async () => {
    const dbName = legacyDbName();
    const action = buildPutAction();
    const outboxEntry = {
      action,
      status: "pending" as const,
      enqueuedAtHlc: action.hlc,
      basedOnGsn: 0,
    };

    const legacy = await openDB<LegacyDBSchema>(dbName, PRE_RESET_SCHEMA_VERSION, {
      upgrade: createLegacyStores,
    });
    await legacy.put("actions", { ...action, subject_ids: ["todo_1"], position: 1 });
    await legacy.put("sequence", { id: ACTION_POSITION_SEQUENCE_ID, value: 1 });
    await legacy.put("cursors", { groupId: "group_1", cursor: 42 });
    await legacy.put("outbox", outboxEntry);
    expect(await legacy.count("actions")).toBe(1);
    expect(await legacy.count("replica")).toBe(0);
    legacy.close();

    const upgraded = await openDB<EbbDBSchema>(dbName, EBB_SCHEMA_VERSION, {
      upgrade: createEbbStores,
    });

    await expectEmptyCurrentSchema(upgraded);
    expect(await upgraded.get("outbox", action.id)).toBeUndefined();
    expect(await createIndexedDBActionLog(upgraded).lastPosition()).toBe(0);
  });
});

describe("IndexedDB v11 → v12 component-hold reset", () => {
  it("discards a v11 database rather than reading conflicts without holds", async () => {
    const dbName = legacyDbName();
    const action = buildPutAction();

    const v11 = await openDB<LegacyDBSchema>(dbName, PRE_COMPONENT_HOLD_SCHEMA_VERSION, {
      upgrade: createLegacyStores,
    });
    await v11.put("outbox", {
      action,
      status: "pending",
      enqueuedAtHlc: action.hlc,
      basedOnGsn: 0,
    });
    expect(await v11.count("outbox")).toBe(1);
    v11.close();

    const current = await openDB<EbbDBSchema>(dbName, EBB_SCHEMA_VERSION, {
      upgrade: createEbbStores,
    });

    expect(await current.get("outbox", action.id)).toBeUndefined();
  });
});

describe("IndexedDB v12 → v13 system-component reset", () => {
  it("discards a v12 database rather than reading membership adjacency keys", async () => {
    const dbName = legacyDbName();
    const action = buildPutAction();

    const v12 = await openDB<LegacyDBSchema>(dbName, PRE_SYSTEM_COMPONENT_SCHEMA_VERSION, {
      upgrade: createLegacyStores,
    });
    await v12.put("relationships", {
      key: "groups\u0000membership\u0000group_1",
      rows: { eg_1: "todo_1" },
    });
    await v12.put("entities", {
      id: "eg_1",
      type: "membership",
      data: { fields: { group_id: { value: "group_1", update_id: "u_1", hlc: action.hlc } } },
    });
    expect(await v12.count("relationships")).toBe(1);
    v12.close();

    const upgraded = await openDB<EbbDBSchema>(dbName, EBB_SCHEMA_VERSION, {
      upgrade: createEbbStores,
    });

    await expectEmptyCurrentSchema(upgraded);
    expect(await upgraded.count("relationships")).toBe(0);
    expect(await upgraded.count("rows")).toBe(0);
    expect(await upgraded.count("components")).toBe(0);
  });
});

describe("IndexedDB v17 → v18 row-list snapshot reset", () => {
  it("discards a v17 database rather than reading a full-row snapshot as a row list", async () => {
    const dbName = legacyDbName();
    const action = buildPutAction();

    const v17 = await openDB<LegacyDBSchema>(dbName, PRE_ROW_LIST_SCHEMA_VERSION, {
      upgrade: createLegacyStores,
    });
    // The shape this version wrote: whole entity rows plus a record-level
    // component-version map on the cursor. Neither is the row-list entry the
    // current version reads.
    await v17.put("replica", {
      type: "todo",
      id: "todo_1",
      model: "todo",
      data: { fields: {} },
      exists: true,
      created_hlc: null,
      updated_hlc: action.hlc,
      deleted_hlc: null,
      last_gsn: 1,
    });
    await v17.put("replicaCursor", {
      id: "replica",
      format: 7,
      position: 1,
      revision: 1,
      componentVersions: { todo_1: { "todo/title": 1 } },
    } as unknown as LegacyDBSchema["replicaCursor"]["value"]);
    expect(await v17.count("replica")).toBe(1);
    v17.close();

    const upgraded = await openDB<EbbDBSchema>(dbName, EBB_SCHEMA_VERSION, {
      upgrade: createEbbStores,
    });

    await expectEmptyCurrentSchema(upgraded);
    expect(await upgraded.count("rows")).toBe(0);
    expect(await upgraded.count("components")).toBe(0);
  });
});

describe("IndexedDB v18 → v19 per-component access reset", () => {
  it("discards a v18 database rather than reading whole-row entities as component records", async () => {
    const dbName = legacyDbName();
    const action = buildPutAction();

    const v18 = await openDB<LegacyDBSchema>(dbName, PRE_COMPONENT_STORE_SCHEMA_VERSION, {
      upgrade: createLegacyStores,
    });
    await v18.put("entities", {
      id: "todo_1",
      model: "todo",
      data: { fields: {} },
      exists: true,
      created_hlc: null,
      updated_hlc: action.hlc,
      deleted_hlc: null,
      last_gsn: 1,
    });
    expect(await v18.count("entities")).toBe(1);
    v18.close();

    const upgraded = await openDB<EbbDBSchema>(dbName, EBB_SCHEMA_VERSION, {
      upgrade: createEbbStores,
    });

    await expectEmptyCurrentSchema(upgraded);
    expect(await upgraded.count("rows")).toBe(0);
    expect(await upgraded.count("components")).toBe(0);
  });
});

describe("IndexedDB v21 → v22 optimistic-mirror reset", () => {
  it("discards a v21 database rather than reading mirrored optimistic rows as committed", async () => {
    const dbName = legacyDbName();
    const action = buildPutAction();
    const outboxEntry = {
      action,
      status: "pending" as const,
      enqueuedAtHlc: action.hlc,
      basedOnGsn: 0,
    };

    const v21 = await openDB<LegacyDBSchema>(dbName, PRE_OPTIMISTIC_MIRROR_SCHEMA_VERSION, {
      upgrade: createLegacyStores,
    });
    // An optimistic row the old entity-store mirror wrote ahead of its Action:
    // it carries no log provenance to tell it from a committed row once the
    // mirror is gone.
    await v21.put("rows", {
      id: "todo_1",
      model: "todo",
      exists: true,
      created_hlc: action.hlc,
      updated_hlc: action.hlc,
      deleted_hlc: null,
      last_gsn: 0,
      componentVersions: { "todo/title": 1 },
    });
    await v21.put("components", {
      id: "todo_1",
      component: "todo/title",
      value: { value: "optimistic title", update_id: "u_local", hlc: action.hlc },
    });
    await v21.put("cursors", { groupId: "group_1", cursor: 42 });
    await v21.put("outbox", outboxEntry);
    await v21.put("sequence", { id: ACTION_POSITION_SEQUENCE_ID, value: 1 });
    expect(await v21.count("rows")).toBe(1);
    expect(await v21.count("components")).toBe(1);
    expect(await v21.count("outbox")).toBe(1);
    v21.close();

    const upgraded = await openDB<EbbDBSchema>(dbName, EBB_SCHEMA_VERSION, {
      upgrade: createEbbStores,
    });

    await expectEmptyCurrentSchema(upgraded);
    expect(await upgraded.get("rows", "todo_1")).toBeUndefined();
    expect(await upgraded.count("components")).toBe(0);
    expect(await upgraded.get("cursors", "group_1")).toBeUndefined();
    expect(await upgraded.get("outbox", action.id)).toBeUndefined();
    expect(await createIndexedDBActionLog(upgraded).lastPosition()).toBe(0);
  });
});

describe("IndexedDB v20 → v21 snapshot removal reset", () => {
  it("discards a v20 database rather than reading rows without version stamps or stale replica stores", async () => {
    const dbName = legacyDbName();
    const action = buildPutAction();

    const v20 = await openDB<LegacyDBSchema>(dbName, PRE_SNAPSHOT_REMOVAL_SCHEMA_VERSION, {
      upgrade: createLegacyStores,
    });
    await v20.put("rows", {
      id: "todo_1",
      model: "todo",
      exists: true,
      created_hlc: null,
      updated_hlc: action.hlc,
      deleted_hlc: null,
      last_gsn: 1,
    });
    await v20.put("replicaCursor", {
      id: "replica",
      format: 8,
      position: 1,
      revision: 1,
    });
    expect(await v20.count("rows")).toBe(1);
    expect(await v20.count("replicaCursor")).toBe(1);
    v20.close();

    const upgraded = await openDB<EbbDBSchema>(dbName, EBB_SCHEMA_VERSION, {
      upgrade: createEbbStores,
    });

    await expectEmptyCurrentSchema(upgraded);
    expect(await upgraded.count("rows")).toBe(0);
    expect(await upgraded.count("components")).toBe(0);
  });
});

describe("IndexedDB v19 → v20 dirty-tracker removal reset", () => {
  it("discards a v19 database rather than reading the dropped dirty tracker and new applied position", async () => {
    const dbName = legacyDbName();

    const v19 = await openDB<LegacyDBSchema>(dbName, PRE_DIRTY_TRACKER_SCHEMA_VERSION, {
      upgrade: createLegacyStores,
    });
    await v19.put("dirty", { entityId: "todo_1", model: "todo" });
    await v19.put("sequence", { id: APPLIED_POSITION_SEQUENCE_ID, value: 12 });
    expect(await v19.count("dirty")).toBe(1);
    v19.close();

    const upgraded = await openDB<EbbDBSchema>(dbName, EBB_SCHEMA_VERSION, {
      upgrade: createEbbStores,
    });

    await expectEmptyCurrentSchema(upgraded);
    expect(await upgraded.get("sequence", APPLIED_POSITION_SEQUENCE_ID)).toEqual({
      id: APPLIED_POSITION_SEQUENCE_ID,
      value: 0,
    });
    expect(await upgraded.get("rows", "todo_1")).toBeUndefined();
    expect(await createIndexedDBActionLog(upgraded).lastPosition()).toBe(0);
  });
});

describe("IndexedDB v10 → v11 component index reset", () => {
  it("discards a v10 database rather than reusing rows the index cannot see", async () => {
    const dbName = legacyDbName();
    const action = buildPutAction();
    const outboxEntry = {
      action,
      status: "pending" as const,
      enqueuedAtHlc: action.hlc,
      basedOnGsn: 0,
    };

    const v10 = await openDB<LegacyDBSchema>(dbName, PRE_COMPONENT_INDEX_SCHEMA_VERSION, {
      upgrade: createLegacyStores,
    });
    await v10.put("actions", { ...action, subject_ids: ["todo_1"], position: 1 });
    await v10.put("sequence", { id: ACTION_POSITION_SEQUENCE_ID, value: 1 });
    await v10.put("entities", { id: "todo_1", type: "todo" });
    await v10.put("outbox", outboxEntry);
    expect(await v10.count("entities")).toBe(1);
    v10.close();

    const upgraded = await openDB<EbbDBSchema>(dbName, EBB_SCHEMA_VERSION, {
      upgrade: createEbbStores,
    });

    await expectEmptyCurrentSchema(upgraded);
    expect(await upgraded.count("rows")).toBe(0);
    expect(await upgraded.count("components")).toBe(0);
    expect(await upgraded.get("outbox", action.id)).toBeUndefined();
    expect(await createIndexedDBActionLog(upgraded).lastPosition()).toBe(0);
  });
});
