import { openDB, type IDBPDatabase } from "idb";
import { describe, expect, it } from "vitest";
import { makeHlc, type Entity } from "@ebbjs/core";

import { buildLinkAction, buildPatchAction, buildPutAction, HLC_BASE } from "../testing/fixtures";
import type { ComponentWrite } from "../types/entity-store";
import { createIndexedDBActionLog } from "./action-log.indexeddb";
import { createIndexedDBDirtyTracker } from "./dirty-tracker.indexeddb";
import { createIndexedDBEntityStore } from "./entity-store.indexeddb";
import { createEbbStores, EBB_SCHEMA_VERSION, type EbbDBSchema } from "./schema";
import { openTestDb } from "./test-db";

const writesOf = (action: {
  readonly updates: readonly unknown[];
  readonly gsn: number;
  readonly hlc?: string;
}): ComponentWrite[] =>
  action.updates.map((update) => ({
    update: update as ComponentWrite["update"],
    gsn: action.gsn,
    hlc: action.hlc ?? makeHlc(HLC_BASE),
  }));

const leaf = (value: unknown, updateId: string, hlc: string) => ({
  value,
  update_id: updateId,
  hlc,
});

const twoComponentRow = (): Entity => ({
  id: "todo_1",
  model: "todo",
  data: {
    fields: {
      title: leaf("Hello", "u_title", makeHlc(HLC_BASE, 0)),
      body: { map: { run_1: leaf("text", "u_body", makeHlc(HLC_BASE, 0)) } },
    },
  },
  exists: true,
  created_hlc: makeHlc(HLC_BASE, 0),
  updated_hlc: makeHlc(HLC_BASE, 0),
  deleted_hlc: null,
  last_gsn: 1,
});

interface InstrumentOptions {
  readonly failRelationshipsPut?: boolean;
  readonly readOnly?: boolean;
}

/**
 * A proxy around an `idb` database that records every transaction and every
 * component write, and can inject a failure into the adjacency index store.
 */
const instrument = (db: IDBPDatabase<EbbDBSchema>, options: InstrumentOptions = {}) => {
  const transactions: { stores: string[]; mode: IDBTransactionMode }[] = [];
  const componentWrites: [method: string, key: string][] = [];
  const armedFailure = options.failRelationshipsPut === true;

  const wrapStore = (name: string, store: object): object =>
    new Proxy(store, {
      get(target, prop) {
        if (name === "components" && (prop === "put" || prop === "delete")) {
          return (valueOrKey: unknown) => {
            if (prop === "put") {
              const record = valueOrKey as { id: string; component: string };
              componentWrites.push(["put", `${record.id}:${record.component}`]);
            } else {
              const key = valueOrKey as [string, string];
              componentWrites.push(["delete", `${key[0]}:${key[1]}`]);
            }
            const value = Reflect.get(target, prop, target);
            return (value as (arg: unknown) => Promise<unknown>).call(target, valueOrKey);
          };
        }
        if (name === "relationships" && prop === "put" && armedFailure) {
          return () => Promise.reject(new Error("relationships write failed"));
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

  const wrapTransaction = (tx: object): object =>
    new Proxy(tx, {
      get(target, prop) {
        if (prop === "objectStore") {
          return (name: string) => {
            const objectStore = (
              Reflect.get(target, prop, target) as (name: string) => object
            ).bind(target);
            return wrapStore(name, objectStore(name));
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

  const proxy = new Proxy(db, {
    get(target, prop) {
      if (prop === "transaction") {
        return (stores: string | string[], mode?: IDBTransactionMode) => {
          const names = Array.isArray(stores) ? stores : [stores];
          const resolvedMode = mode ?? "readonly";
          if (options.readOnly === true && resolvedMode !== "readonly") {
            throw new Error(`read must not open a ${resolvedMode} transaction`);
          }
          transactions.push({ stores: names, mode: resolvedMode });
          const tx = (
            target.transaction as unknown as (
              stores: string | string[],
              mode?: IDBTransactionMode,
            ) => object
          )(stores, mode);
          return wrapTransaction(tx);
        };
      }
      if (
        options.readOnly === true &&
        (prop === "put" || prop === "add" || prop === "delete" || prop === "clear")
      ) {
        return () => {
          throw new Error(`read must not call ${String(prop)}`);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as IDBPDatabase<EbbDBSchema>;

  return { proxy, transactions, componentWrites };
};

describe("IndexedDB per-component store transactions (#980, #272)", () => {
  const harness = async (options: InstrumentOptions = {}) => {
    const db = await openTestDb("per-component-store");
    const instrumented = instrument(db, options);
    const entityStore = createIndexedDBEntityStore(
      instrumented.proxy,
      createIndexedDBActionLog(db),
      createIndexedDBDirtyTracker(db),
    );
    return { db, ...instrumented, entityStore };
  };

  it("writes a row envelope, its component and the edge index in one transaction", async () => {
    const { entityStore, transactions } = await harness();
    const link = buildLinkAction(
      {
        sourceId: "todo_1",
        model: "todo",
        present: [{ as: "list", type: "todo_list", targetId: "list_1" }],
      },
      1,
    );

    await entityStore.writeComponents(writesOf(link));

    expect(transactions).toHaveLength(1);
    expect(transactions[0]?.mode).toBe("readwrite");
    expect([...(transactions[0]?.stores ?? [])].sort()).toEqual([
      "components",
      "relationships",
      "rows",
    ]);
  });

  it("rolls back the row and component write when the index write fails", async () => {
    const { db, entityStore } = await harness({ failRelationshipsPut: true });
    const link = buildLinkAction(
      {
        sourceId: "todo_1",
        model: "todo",
        present: [{ as: "list", type: "todo_list", targetId: "list_1" }],
      },
      1,
    );

    await expect(entityStore.writeComponents(writesOf(link))).rejects.toThrow(
      "relationships write failed",
    );

    // The row write preceded the failed index write in the same transaction,
    // so this proves the transaction rolled it back rather than leaving a row
    // without its edge index (#272).
    expect(await db.get("rows", "todo_1")).toBeUndefined();
    expect(await db.count("components")).toBe(0);
    expect(await db.count("relationships")).toBe(0);
  });

  it("writeComponent touches only the component it names", async () => {
    const { entityStore, transactions, componentWrites } = await harness();
    await entityStore.set(twoComponentRow());
    transactions.length = 0;
    componentWrites.length = 0;

    const patch = buildPatchAction();
    await entityStore.writeComponent({
      update: patch.updates[0]!,
      gsn: patch.gsn,
      hlc: patch.hlc ?? makeHlc(HLC_BASE),
    });

    expect(transactions).toHaveLength(1);
    expect(componentWrites).toEqual([["put", "todo_1:todo/title"]]);
    expect(await entityStore.readComponent("todo_1", "todo/body")).toEqual(
      twoComponentRow().data.fields.body,
    );
  });

  it("writeComponents applies a whole batch in one transaction", async () => {
    const { entityStore, transactions } = await harness();
    const put = buildPutAction();
    const patch = buildPatchAction();

    await entityStore.writeComponents([...writesOf(put), ...writesOf(patch)]);

    expect(transactions).toHaveLength(1);
    expect(await entityStore.readComponent("todo_1", "todo/title")).toEqual(
      leaf("Updated", "u_2_title", makeHlc(HLC_BASE, 1)),
    );
  });

  it("a second connection reads one component with the writer closed and writes nothing", async () => {
    const dbName = `ebb-reader-${Date.now()}-${Math.random()}`;
    const writerDb = await openDB<EbbDBSchema>(dbName, EBB_SCHEMA_VERSION, {
      upgrade: createEbbStores,
    });
    const writerStore = createIndexedDBEntityStore(
      writerDb,
      createIndexedDBActionLog(writerDb),
      createIndexedDBDirtyTracker(writerDb),
    );
    await writerStore.set(twoComponentRow());
    writerDb.close();

    const readerConnection = await openDB<EbbDBSchema>(dbName, EBB_SCHEMA_VERSION, {
      upgrade: createEbbStores,
    });
    const reader = instrument(readerConnection, { readOnly: true });
    const readerStore = createIndexedDBEntityStore(
      reader.proxy,
      createIndexedDBActionLog(readerConnection),
      createIndexedDBDirtyTracker(readerConnection),
    );

    expect(await readerStore.readComponent("todo_1", "todo/title")).toEqual(
      leaf("Hello", "u_title", makeHlc(HLC_BASE, 0)),
    );
    expect(await readerStore.rowMeta("todo_1")).toMatchObject({ id: "todo_1", model: "todo" });
    expect(await readerStore.componentsOf("todo_1")).toEqual(["todo/body", "todo/title"]);
    expect(await readerStore.idsByModel("todo")).toEqual(["todo_1"]);
    expect(await readerConnection.get("dirty", "todo_1")).toBeUndefined();
    readerConnection.close();
  });
});
