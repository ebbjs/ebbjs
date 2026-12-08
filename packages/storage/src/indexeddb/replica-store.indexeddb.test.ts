import { describe, expect, it } from "vitest";
import { defineReplicaStoreTests } from "../testing/replica-store.test-suite";
import { createIndexedDBReplicaStore } from "./replica-store.indexeddb";
import { REPLICA_RECORD_FORMAT } from "../internal/replica-record";
import { entryOf } from "../replica/row-index";
import { buildTodoEntity, HLC_BASE } from "../testing/fixtures";
import { openTestDb } from "./test-db";
import { makeHlc } from "@ebbjs/core";
import { REPLICA_CURSOR_ID, type EbbDBSchema } from "./schema";

const factory = async () => {
  const db = await openTestDb("replica");
  return createIndexedDBReplicaStore(db);
};

defineReplicaStoreTests({
  name: "IndexedDB",
  factory,
});

const entry = () =>
  entryOf(buildTodoEntity("todo_1", "Hello", makeHlc(HLC_BASE)), { "todo/title": 1 });

describe("IndexedDB ReplicaStore corruption", () => {
  it("reads a cursor with a non-numeric format as null", async () => {
    const db = await openTestDb("replica-corrupt-cursor");
    const store = createIndexedDBReplicaStore(db);
    await db.put("replicaCursor", {
      id: REPLICA_CURSOR_ID,
      format: "not-a-number",
      position: 0,
      revision: 0,
    } as unknown as EbbDBSchema["replicaCursor"]["value"]);

    expect(await store.load()).toBe(null);
  });

  it("reads a cursor missing its watermark fields as null", async () => {
    const db = await openTestDb("replica-corrupt-row");
    const store = createIndexedDBReplicaStore(db);
    await db.put("replicaCursor", {
      id: REPLICA_CURSOR_ID,
    } as unknown as EbbDBSchema["replicaCursor"]["value"]);

    expect(await store.load()).toBe(null);
  });

  it("reads an entry with a non-string id as null", async () => {
    const db = await openTestDb("replica-corrupt-entity");
    const store = createIndexedDBReplicaStore(db);
    await db.put("replicaCursor", {
      id: REPLICA_CURSOR_ID,
      format: REPLICA_RECORD_FORMAT,
      position: 0,
      revision: 0,
    });
    // The composite key accepts a numeric id, but the entry shape does not.
    await db.put("replica", {
      ...entry(),
      id: 123,
    } as unknown as EbbDBSchema["replica"]["value"]);

    expect(await store.load()).toBe(null);
  });

  it("reads a full-row snapshot left in the store as null", async () => {
    const db = await openTestDb("replica-legacy-entity");
    const store = createIndexedDBReplicaStore(db);
    await db.put("replicaCursor", {
      id: REPLICA_CURSOR_ID,
      format: REPLICA_RECORD_FORMAT,
      position: 0,
      revision: 0,
    });
    await db.put("replica", {
      id: "todo_1",
      model: "todo",
      data: { fields: {} },
      exists: true,
      created_hlc: null,
      updated_hlc: makeHlc(HLC_BASE),
      deleted_hlc: null,
      last_gsn: 1,
    } as unknown as EbbDBSchema["replica"]["value"]);

    expect(await store.load()).toBe(null);
  });
});
