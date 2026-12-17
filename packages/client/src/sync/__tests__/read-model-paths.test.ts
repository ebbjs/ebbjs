/**
 * Path ledger for the one-reader-per-question invariant (#1038).
 *
 * Every read path is counted through a proxy over the StorageAdapter and a
 * wrapper over the replica's read surface. The assertions pin which model each
 * path asks: a query-by or whole-row store read appearing where the replica
 * index answers fails the ledger, and a store read staying where the table says
 * the replica answers does too.
 */

import { describe, expect, it } from "vitest";
import type { Action, Entity } from "@ebbjs/core";
import { createMemoryAdapter } from "@ebbjs/storage/memory";
import type { Replica, StorageAdapter } from "@ebbjs/storage/types";
import { e } from "@ebbjs/schema";
import { defineRelationship, defineModel, defineSchema } from "@ebbjs/schema";
import { defineAction } from "../../schema/action";

import { createBackfill } from "../backfill";
import { createClient } from "../client";
import {
  entityRow,
  linkRow,
  membershipRow,
  platformEntity,
  seedReplicaRow,
  testActions,
  jsonResponse,
} from "../test-utils";

const SERVER_URL = "http://localhost:4000";
const ACTOR_ID = "actor_1";

const todo = defineModel("todo", { title: e.string() });
const list = defineModel("list", { name: e.string() });
const schema = defineSchema({
  models: { todo, list },
  relationships: {
    todo_list: defineRelationship({
      source: todo,
      target: list,
      as: "list",
      sourceCardinality: "many",
    }),
  },
  version: 1,
});

const setLinksReplace = defineAction(
  schema,
  ({ todo: todos }, params: { id: string; as: string; targets: readonly string[] }): void => {
    todos.setLinks(params.id, params.as, { replace: params.targets });
  },
);

interface Ledger {
  storeGet: number;
  storeQuery: number;
  storeQueryBy: number;
  storeRowMeta: number;
  storeComponentsOf: number;
  storeReadComponent: number;
  storeIdsByModel: number;
  replicaReads: number;
  replicaCalls: Record<string, number>;
}

const emptyLedger = (): Ledger => ({
  storeGet: 0,
  storeQuery: 0,
  storeQueryBy: 0,
  storeRowMeta: 0,
  storeComponentsOf: 0,
  storeReadComponent: 0,
  storeIdsByModel: 0,
  replicaReads: 0,
  replicaCalls: {},
});

const resetLedger = (ledger: Ledger): void => {
  const fresh = emptyLedger();
  Object.assign(ledger, fresh);
};

const readMethods = [
  "get",
  "base",
  "iterate",
  "read",
  "hold",
  "isComponentResident",
  "residentComponents",
  "carriedComponents",
  "componentVersion",
  "relationships",
  "components",
  "memberships",
  "membershipLinks",
  "membershipRows",
] as const;

/** Count every entity-store read through a proxy over the storage adapter. */
function proxyStorage(storage: StorageAdapter, ledger: Ledger): StorageAdapter {
  const entities = new Proxy(storage.entities, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== "function" || typeof property !== "string") return value;
      return (...args: unknown[]) => {
        if (property === "get") ledger.storeGet += 1;
        else if (property === "query") ledger.storeQuery += 1;
        else if (property.startsWith("queryBy")) ledger.storeQueryBy += 1;
        else if (property === "rowMeta") ledger.storeRowMeta += 1;
        else if (property === "componentsOf") ledger.storeComponentsOf += 1;
        else if (property === "readComponent") ledger.storeReadComponent += 1;
        else if (property === "idsByModel") ledger.storeIdsByModel += 1;
        return (value as (...args: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  return new Proxy(storage, {
    get(target, property, receiver) {
      if (property === "entities") return entities;
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** Count every replica read through the replica's read surface. */
function wrapReplica(replica: Replica, ledger: Ledger): void {
  const replicaRecord = replica as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const name of readMethods) {
    const original = replicaRecord[name];
    replicaRecord[name] = (...args: unknown[]) => {
      ledger.replicaReads += 1;
      ledger.replicaCalls[name] = (ledger.replicaCalls[name] ?? 0) + 1;
      return original.apply(replica, args);
    };
  }
}

const mkClient = () => {
  const storage = createMemoryAdapter();
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.endsWith("/sync/handshake")) {
      return jsonResponse({
        actor_id: ACTOR_ID,
        groups: [
          {
            id: "g_1",
            permissions: ["todo.*", "ebb/grant.*", "ebb/membership.*"],
            cursor_valid: true,
            reason: null,
            cursor: 0,
          },
        ],
      });
    }
    if (url.includes("/entities/")) return new Response("not found", { status: 404 });
    return jsonResponse({ rejected: [] });
  }) as typeof fetch;
  const ledger = emptyLedger();
  const adapter = proxyStorage(storage, ledger);
  const client = createClient({
    serverUrl: SERVER_URL,
    actorId: ACTOR_ID,
    storage: adapter,
    schema,
    actions: { ...testActions(schema), setLinksReplace },
    fetchImpl,
  });
  wrapReplica(client.replica, ledger);
  const seed = async (row: Entity): Promise<void> => {
    await storage.entities.set(row);
    seedReplicaRow(client.replica, row);
  };
  return { storage, client, adapter, ledger, seed };
};

describe("read-model path ledger", () => {
  it("backfill scans the replica index and checks presence there", async () => {
    const { client, adapter, ledger, seed } = mkClient();
    await seed(membershipRow("eg_1", "post_1", "g_1"));
    await client.hydrateReplica();
    resetLedger(ledger);

    const backfill = createBackfill({
      storage: adapter,
      replica: client.replica,
      fetchEntity: async () => null,
    });
    await backfill.run();

    expect(ledger).toMatchObject({
      storeGet: 0,
      storeQuery: 0,
      storeQueryBy: 0,
      storeRowMeta: 0,
      storeComponentsOf: 0,
      storeReadComponent: 0,
      storeIdsByModel: 0,
    });
    expect(ledger.replicaReads).toBe(4);
    expect(ledger.replicaCalls["components"]).toBe(1);
    expect(ledger.replicaCalls["get"]).toBe(3);
  });

  it("permission reads the local view and queries the store only for out-of-scope fallbacks", async () => {
    const { client, ledger, seed } = mkClient();
    await seed(entityRow("todo_1", "todo", { title: "Ship" }));
    await seed(membershipRow("eg_1", "todo_1", "g_1"));
    await client.handshake();
    await client.hydrateReplica();
    resetLedger(ledger);

    await expect(client.can("todo_1", "update")).resolves.toEqual({
      kind: "allowed",
      groupIds: ["g_1"],
    });

    // Membership and grant fallback lookups still ask the store which rows
    // exist, but the subject, its memberships and its grants are read whole
    // from the replica: no row-envelope or component store reads.
    expect(ledger.storeQueryBy).toBe(2);
    expect(ledger.storeQuery).toBe(0);
    expect(ledger.storeGet).toBe(0);
    expect(ledger.storeRowMeta).toBe(0);
    expect(ledger.storeReadComponent).toBe(0);
    expect(ledger.replicaCalls["get"]).toBe(2);
    expect(ledger.replicaCalls["components"]).toBe(1);
    expect(ledger.replicaCalls["membershipLinks"]).toBe(1);
  });

  it("pre-sync capture reads the local view rather than the committed store", async () => {
    const { client, storage, ledger } = mkClient();
    const row = entityRow("todo_1", "todo", { title: "Before" });
    await storage.entities.set(row);
    await client.outbox.enqueue({
      id: "act_local",
      actor_id: ACTOR_ID,
      hlc: "1",
      gsn: 0,
      updates: [
        {
          id: "u_local",
          subject_id: "todo_1",
          component: "todo/title",
          method: "replace",
          data: { value: "mine", update_id: "u_local", hlc: "1" },
        },
      ],
    });
    await client.hydrateReplica();
    resetLedger(ledger);

    await (
      client as unknown as { capturePreSyncSnapshots(id: string): Promise<void> }
    ).capturePreSyncSnapshots("cu_1");

    expect(ledger.storeGet).toBe(0);
    expect(ledger.storeQueryBy).toBe(0);
    expect(ledger.storeQuery).toBe(0);
    expect(ledger.storeRowMeta).toBe(0);
    expect(ledger.storeComponentsOf).toBe(0);
    expect(ledger.storeReadComponent).toBe(0);
    expect(ledger.replicaCalls["get"]).toBe(1);
    expect(ledger.replicaCalls["carriedComponents"]).toBe(1);
    expect(ledger.replicaCalls["isComponentResident"]).toBe(1);
  });

  it("conflict base reads the durable row from the store", async () => {
    const { client, storage, ledger } = mkClient();
    await storage.entities.set(entityRow("todo_1", "todo", { title: "Before" }));
    await client.outbox.enqueue({
      id: "act_local",
      actor_id: ACTOR_ID,
      hlc: "1",
      gsn: 0,
      updates: [
        {
          id: "u_local",
          subject_id: "todo_1",
          component: "todo/title",
          method: "replace",
          data: { value: "mine", update_id: "u_local", hlc: "1" },
        },
      ],
    });
    await client.hydrateReplica();
    resetLedger(ledger);
    const peer: Action = {
      id: "act_peer",
      actor_id: "actor_2",
      hlc: "2",
      gsn: 9,
      updates: [
        {
          id: "u_peer",
          subject_id: "todo_1",
          component: "todo/title" as const,
          method: "replace",
          data: { value: "theirs", update_id: "u_peer", hlc: "2" },
        },
      ],
    };

    await client.outbox.detectConflicts([peer], "cu_1");

    expect(ledger.storeGet).toBe(1);
    expect(ledger.storeQueryBy).toBe(0);
    expect(ledger.storeQuery).toBe(0);
    expect(ledger.storeRowMeta).toBe(0);
    expect(ledger.storeComponentsOf).toBe(0);
    expect(ledger.storeReadComponent).toBe(0);
    expect(ledger.replicaReads).toBe(0);
  });

  it("write-provider entity falls back to the committed store for an absent replica row", async () => {
    const { client, ledger } = mkClient();
    await client.hydrateReplica();
    resetLedger(ledger);

    await expect(
      client.actions.duplicate({ entity: "todo", id: "todo_missing" }),
    ).rejects.toBeInstanceOf(Error);

    expect(ledger.storeGet).toBe(1);
    expect(ledger.storeQueryBy).toBe(0);
    expect(ledger.storeQuery).toBe(0);
    expect(ledger.storeRowMeta).toBe(0);
    expect(ledger.storeComponentsOf).toBe(0);
    expect(ledger.storeReadComponent).toBe(0);
    expect(ledger.replicaCalls["get"]).toBe(1);
  });

  it("write-provider relationshipTargets reads the replica adjacency index", async () => {
    const { client, ledger, seed } = mkClient();
    const relType = client.registry.getRelationship("todo", "list")?.type ?? "list";
    await seed(
      linkRow("todo_1", "todo", [{ as: "list", type: relType, targetId: "l_1" }], {
        title: "Ship",
      }),
    );
    await seed(membershipRow("eg_1", "todo_1", "g_1"));
    await client.hydrateReplica();
    resetLedger(ledger);

    await client.actions.setLinksReplace({
      id: "todo_1",
      as: "list",
      targets: ["l_1"],
    });

    expect(ledger.storeGet).toBe(0);
    expect(ledger.storeQueryBy).toBe(0);
    expect(ledger.storeQuery).toBe(0);
    expect(ledger.storeRowMeta).toBe(0);
    expect(ledger.storeComponentsOf).toBe(0);
    expect(ledger.storeReadComponent).toBe(0);
    expect(ledger.replicaCalls["relationships"]).toBeGreaterThan(0);
    expect(ledger.replicaCalls["membershipLinks"]).toBeGreaterThan(0);
  });

  it("write-provider grants reads the replica grant index and rows with a store fallback", async () => {
    const { client, ledger, seed } = mkClient();
    await seed(
      platformEntity("gm_1", "grant", {
        group_id: "g_1",
        actor_id: ACTOR_ID,
        permissions: ["grant.*"],
      }),
    );
    await client.hydrateReplica();
    resetLedger(ledger);

    await expect(client.actions.deleteMembership({ id: "gm_1" })).rejects.toBeInstanceOf(Error);

    // The grant index is queried for evicted/out-of-scope rows; the seeded
    // grant itself is read from the replica.
    expect(ledger.storeQueryBy).toBe(1);
    expect(ledger.storeGet).toBe(0);
    expect(ledger.storeQuery).toBe(0);
    expect(ledger.storeRowMeta).toBe(0);
    expect(ledger.storeComponentsOf).toBe(0);
    expect(ledger.storeReadComponent).toBe(0);
    expect(ledger.replicaCalls["components"]).toBeGreaterThan(0);
    expect(ledger.replicaCalls["get"]).toBeGreaterThan(0);
  });

  it("write-provider memberships reads the replica membership index", async () => {
    const { client, ledger, seed } = mkClient();
    await seed(membershipRow("eg_1", "todo_1", "g_1"));
    await client.hydrateReplica();
    resetLedger(ledger);

    await client.actions.addToGroup({ entity: "todo", id: "todo_1", group: "g_1" });

    expect(ledger.storeGet).toBe(0);
    expect(ledger.storeQueryBy).toBe(0);
    expect(ledger.storeQuery).toBe(0);
    expect(ledger.storeRowMeta).toBe(0);
    expect(ledger.storeComponentsOf).toBe(0);
    expect(ledger.storeReadComponent).toBe(0);
    expect(ledger.replicaCalls["membershipLinks"]).toBe(1);
  });

  it("getRow projects from the replica index with no whole-row or metadata store read", async () => {
    const { client, ledger, seed } = mkClient();
    await seed(entityRow("todo_1", "todo", { title: "Ship" }));
    await client.hydrateReplica();
    resetLedger(ledger);

    const row = await client.todo.get("todo_1");

    expect(row).toMatchObject({ id: "todo_1", title: "Ship" });
    expect(ledger.storeGet).toBe(0);
    expect(ledger.storeQueryBy).toBe(0);
    expect(ledger.storeQuery).toBe(0);
    expect(ledger.storeRowMeta).toBe(0);
    expect(ledger.storeComponentsOf).toBe(0);
    expect(ledger.storeReadComponent).toBe(0);
    expect(ledger.replicaReads).toBeGreaterThan(0);
  });
});
