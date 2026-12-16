/**
 * Replica lifecycle (#499): cold start from the durable store, group-scope
 * eviction, and materialized-set observability.
 */

import { describe, expect, it, vi } from "vitest";
import { makeHlc, type Action, type FieldValue, type Update } from "@ebbjs/core";
import { createMemoryAdapter } from "@ebbjs/storage/memory";
import { defineComponent, defineModel, defineSchema, e } from "@ebbjs/schema";

import { evictableRowIds, scopeEvictedGroupIds } from "../scope-eviction";
import { createClient } from "../client";
import { emptyQuery } from "../query";
import type { SyncClientOptions } from "../types";
import {
  callApplyAction,
  emptyCatchUpResponse,
  linkAction,
  openSseResponse,
  rowComponents,
  waitFor,
} from "../test-utils";

const SERVER_URL = "http://localhost:4000";
const ACTOR_ID = "actor_1";

const field = (value: unknown, updateId: string, ms: number): FieldValue => ({
  value,
  update_id: updateId,
  hlc: makeHlc(ms),
});

const action = (id: string, gsn: number, ms: number, updates: Update[]): Action => ({
  id,
  actor_id: ACTOR_ID,
  hlc: makeHlc(ms),
  gsn,
  updates,
});

const put = (
  id: string,
  type: string,
  fields: Record<string, unknown>,
  opts: { actionId: string; gsn: number; ms: number },
): Action =>
  action(
    opts.actionId,
    opts.gsn,
    opts.ms,
    rowComponents(type, fields).map(
      ([component, value]): Update => ({
        id: `u_${opts.actionId}_${component}`,
        subject_id: id,
        component,
        method: "replace" as const,
        data: field(value, `u_${opts.actionId}`, opts.ms),
      }),
    ),
  );

const membership = (
  rowId: string,
  entityId: string,
  groupId: string,
  opts: { actionId: string; gsn: number; ms: number },
): Action => put(rowId, "membership", { entity_id: entityId, group_id: groupId }, opts);

const mkClient = (
  storage: ReturnType<typeof createMemoryAdapter>,
  opts: Omit<SyncClientOptions, "serverUrl" | "actorId"> = {},
) =>
  createClient({
    serverUrl: SERVER_URL,
    actorId: ACTOR_ID,
    storage,
    fetchImpl: (async () =>
      new Response(JSON.stringify({ rejected: [] }), { status: 200 })) as unknown as typeof fetch,
    ...opts,
  });

const streamingFetch = () =>
  vi.fn(async (url: string) => {
    if (url.includes("/sync/groups/")) return emptyCatchUpResponse();
    if (url.includes("/sync/live")) return openSseResponse();
    if (url.includes("/entities/")) return new Response("not found", { status: 404 });
    return new Response(JSON.stringify({ rejected: [] }), { status: 200 });
  }) as unknown as typeof fetch;

const noteSchema = () =>
  defineSchema({
    models: {
      note: defineModel("note", {
        title: e.string(),
        body: defineComponent("note/body", e.map(e.string())),
      }),
    },
    version: 1,
  });

/** One note with a leaf title and a map-shaped body, the removable shape. */
const notePut = (opts: { actionId: string; gsn: number; ms: number }): Action =>
  action(opts.actionId, opts.gsn, opts.ms, [
    {
      id: `u_create_${opts.actionId}`,
      subject_id: "note_1",
      model: "note",
      method: "create",
      hlc: makeHlc(opts.ms),
      data: null,
    },
    {
      id: `u_title_${opts.actionId}`,
      subject_id: "note_1",
      component: "note/title",
      method: "replace",
      data: field("One", "u_title", opts.ms),
    },
    {
      id: `u_body_${opts.actionId}`,
      subject_id: "note_1",
      component: "note/body",
      method: "merge",
      data: { map: { block_0: field("300 KB body", "u_body", opts.ms) } },
    },
  ]);

describe("replica cold start (#1038)", () => {
  it("rebuilds the row list from the durable store with an empty tail", async () => {
    const storage = createMemoryAdapter();
    const client = mkClient(storage);
    await callApplyAction(
      client,
      put("todo_1", "todo", { title: "One" }, { actionId: "a_1", gsn: 1, ms: 10 }),
    );
    await callApplyAction(
      client,
      put("todo_2", "todo", { title: "Two" }, { actionId: "a_2", gsn: 2, ms: 20 }),
    );

    const reloaded = mkClient(storage);
    await reloaded.hydrateReplica();
    expect(reloaded.replica.get("todo_1")?.data.fields.title.value).toBe("One");
    expect(reloaded.replica.get("todo_2")?.data.fields.title.value).toBe("Two");
    expect(reloaded.replicaLoad).toMatchObject({
      rowsRebuilt: 2,
      leafComponentsRead: 2,
      tailEntries: 0,
      tailActions: 0,
      outboxEntries: 0,
      position: 2,
      revision: 2,
    });
  });

  it("reads no removable component's value on cold start", async () => {
    const storage = createMemoryAdapter();
    const schema = noteSchema();
    const writer = mkClient(storage, { schema });
    await callApplyAction(writer, notePut({ actionId: "a_1", gsn: 1, ms: 10 }));

    // The store's rebuilt count is a seam on what it actually read: the
    // declared map-shaped body is never read, so the count covers the title
    // alone.
    const rebuild = vi.spyOn(storage.entities, "rebuildRows");
    const reader = mkClient(storage, { schema });
    await reader.hydrateReplica();
    const options = rebuild.mock.calls[0]?.[0];
    expect(options?.readValue?.("note/body")).toBe(false);
    expect(options?.readValue?.("note/title")).toBe(true);
    rebuild.mockRestore();

    expect(reader.replicaLoad).toMatchObject({
      rowsRebuilt: 1,
      leafComponentsRead: 1,
      tailEntries: 0,
    });
    expect(reader.replica.carriedComponents("note_1")).toContain("note/body");
    expect(reader.replica.isComponentResident("note_1", "note/body")).toBe(false);
    expect(reader.replica.get("note_1")?.data.fields.body).toBeUndefined();
    expect(reader.replica.get("note_1")?.data.fields.title.value).toBe("One");
    // The durable row stamp keeps the component's written version.
    expect(reader.replica.componentVersion("note_1", "note/body")).toBe(1);
  });

  it("starts from appliedPosition and repairs the tail past it", async () => {
    const storage = createMemoryAdapter();
    const writer = mkClient(storage);
    await callApplyAction(
      writer,
      put("todo_1", "todo", { title: "One" }, { actionId: "a_1", gsn: 1, ms: 10 }),
    );
    await callApplyAction(
      writer,
      put("todo_2", "todo", { title: "Two" }, { actionId: "a_2", gsn: 2, ms: 20 }),
    );

    // A crash between the log append and the component write leaves action 3
    // in the log while the store still stops at applied position 2.
    const writes = vi.spyOn(storage.entities, "writeComponents");
    writes.mockImplementationOnce(async () => {});
    await callApplyAction(
      writer,
      put("todo_3", "todo", { title: "Three" }, { actionId: "a_3", gsn: 3, ms: 30 }),
    );
    writes.mockRestore();

    expect(await storage.actions.lastPosition()).toBe(3);
    expect(await storage.entities.appliedPosition()).toBe(2);
    expect(await storage.entities.readComponent("todo_3", "todo/title")).toBeUndefined();

    const reader = mkClient(storage);
    await reader.hydrateReplica();

    // The reloading client is the store's writer, so it repaired the
    // log-ahead-of-store gap and advanced the applied position as it ingested
    // the tail.
    expect(await storage.entities.appliedPosition()).toBe(3);
    expect(await storage.entities.readComponent("todo_3", "todo/title")).toBeDefined();
    expect(reader.replicaLoad).toMatchObject({
      rowsRebuilt: 2,
      leafComponentsRead: 2,
      tailEntries: 1,
      tailActions: 1,
      position: 3,
    });
    expect(reader.replica.get("todo_3")?.data.fields.title.value).toBe("Three");
  });

  it("reports the rows rebuilt, leaf reads and tail repaired", async () => {
    const storage = createMemoryAdapter();
    const writer = mkClient(storage);
    for (let i = 1; i <= 30; i += 1) {
      await callApplyAction(
        writer,
        put(
          `todo_${i}`,
          "todo",
          { title: `Title ${i}` },
          {
            actionId: `a_${i}`,
            gsn: i,
            ms: i,
          },
        ),
      );
    }
    const writes = vi.spyOn(storage.entities, "writeComponents");
    for (let i = 31; i <= 33; i += 1) writes.mockImplementationOnce(async () => {});
    for (let i = 31; i <= 33; i += 1) {
      await callApplyAction(
        writer,
        put(
          `todo_${i}`,
          "todo",
          { title: `Title ${i}` },
          {
            actionId: `a_${i}`,
            gsn: i,
            ms: i,
          },
        ),
      );
    }
    writes.mockRestore();

    const reader = mkClient(storage);
    await reader.hydrateReplica();

    expect(reader.replicaLoad).not.toBeNull();
    expect(reader.replicaLoad).toMatchObject({
      rowsRebuilt: 30,
      leafComponentsRead: 30,
      tailEntries: 3,
      tailActions: 3,
      outboxEntries: 0,
      position: 33,
    });
    expect(reader.replicaLoad?.durationMs).toBeGreaterThanOrEqual(0);
    expect(reader.replicaLoad?.revision).toBeGreaterThanOrEqual(33);
    expect(reader.replicaStats).toMatchObject({
      entities: 33,
      position: 33,
      byModel: { todo: 33 },
    });
    expect(await storage.entities.appliedPosition()).toBe(33);
  });
});

describe("replica scope eviction (#499)", () => {
  const seedGroups = async (client: ReturnType<typeof mkClient>): Promise<void> => {
    await callApplyAction(
      client,
      put("group_1", "group", { name: "One" }, { actionId: "a_g1", gsn: 1, ms: 10 }),
    );
    await callApplyAction(
      client,
      put("group_2", "group", { name: "Two" }, { actionId: "a_g2", gsn: 2, ms: 20 }),
    );
    await callApplyAction(
      client,
      put("todo_1", "todo", { title: "One" }, { actionId: "a_t1", gsn: 3, ms: 30 }),
    );
    await callApplyAction(
      client,
      put("todo_2", "todo", { title: "Two" }, { actionId: "a_t2", gsn: 4, ms: 40 }),
    );
    await callApplyAction(
      client,
      membership("eg_1", "todo_1", "group_1", { actionId: "a_eg1", gsn: 5, ms: 50 }),
    );
    await callApplyAction(
      client,
      membership("eg_2", "todo_2", "group_2", { actionId: "a_eg2", gsn: 6, ms: 60 }),
    );
    // An edge crosses scope on its source row: `todo_1` is in the subscribed
    // group and points at a row that is not.
    await callApplyAction(
      client,
      linkAction({
        id: "a_rel",
        hlc: makeHlc(1_711_036_800_070),
        gsn: 7,
        sourceId: "todo_1",
        edges: [{ as: "related", type: "todo", targetId: "todo_2" }],
      }),
    );
  };

  it("computes the rows unreachable from the subscribed groups", async () => {
    const storage = createMemoryAdapter();
    const client = mkClient(storage);
    await seedGroups(client);

    expect(scopeEvictedGroupIds(client.replica, ["group_1"])).toEqual(["group_2"]);
    expect([...evictableRowIds(client.replica, ["group_1"])].sort()).toEqual(
      ["eg_2", "group_2", "todo_2"].sort(),
    );
    // A row in a subscribed group survives a relationship that crosses scope.
    expect(evictableRowIds(client.replica, ["group_1"])).not.toContain("todo_1");
  });

  it("drops a leaving group's rows and keeps the rest resident", async () => {
    const storage = createMemoryAdapter();
    const client = mkClient(storage, { fetchImpl: streamingFetch() });
    await seedGroups(client);

    const both = client.subscribe(["group_1", "group_2"], 0, () => {});
    expect(client.replica.get("todo_2")).toBeDefined();

    const onlyFirst = client.subscribe(["group_1"], 0, () => {});
    expect(client.replica.get("todo_1")).toBeDefined();
    expect(client.replica.get("group_1")).toBeDefined();
    expect(client.replica.get("todo_2")).toBeUndefined();
    expect(client.replica.get("group_2")).toBeUndefined();
    expect(client.replica.get("eg_2")).toBeUndefined();
    expect(client.replicaStats.entities).toBeLessThan(7);

    onlyFirst();
    both();
  });

  it("does not evict when the SSE session is torn down", async () => {
    const storage = createMemoryAdapter();
    const client = mkClient(storage, { fetchImpl: streamingFetch() });
    await seedGroups(client);

    const unsubscribe = client.subscribe(["group_1"], 0, () => {});
    unsubscribe();
    expect(client.replica.get("todo_1")).toBeDefined();
    expect(client.replica.get("group_1")).toBeDefined();
  });

  it("restores an evicted group from the durable base when it is subscribed again", async () => {
    const storage = createMemoryAdapter();
    const client = mkClient(storage, { fetchImpl: streamingFetch() });
    await seedGroups(client);

    client.subscribe(["group_1"], 0, () => {});
    expect(client.replica.get("todo_2")).toBeUndefined();

    const second = client.subscribe(["group_2"], 0, () => {});
    await waitFor(() => client.replica.get("todo_2") !== undefined);
    expect(client.replica.get("todo_1")).toBeUndefined();
    expect(client.replica.get("group_2")).toBeDefined();
    second();
  });

  it("invalidates retained queries when restored rows come back at the same revision", async () => {
    const storage = createMemoryAdapter();
    const client = mkClient(storage, { fetchImpl: streamingFetch() });
    await seedGroups(client);
    client.subscribe(["group_1"], 0, () => {});

    const store = client.results.watch("rows", emptyQuery("todo"), {
      ready: () => {},
      isReady: () => true,
      execute: () => client.replica.iterate("todo"),
    });
    store.subscribe(() => {});
    await waitFor(() => store.getSnapshot().data?.length === 1);
    expect(store.getSnapshot().data?.map((row) => row.id)).toEqual(["todo_1"]);

    client.subscribe(["group_1", "group_2"], 0, () => {});
    await waitFor(() => store.getSnapshot().data?.length === 2);
    expect(
      store
        .getSnapshot()
        .data?.map((row) => row.id)
        .sort(),
    ).toEqual(["todo_1", "todo_2"]);
  });

  it("keeps the evicted group's rows durable so a cold start still rebuilds them", async () => {
    const storage = createMemoryAdapter();
    const client = mkClient(storage, { fetchImpl: streamingFetch() });
    await seedGroups(client);

    client.subscribe(["group_1"], 0, () => {});
    expect(client.replica.get("todo_2")).toBeUndefined();

    // Scope eviction is memory-only: the store is unscoped and holds every
    // applied row for the next cold start.
    const reloaded = mkClient(storage);
    await reloaded.hydrateReplica();
    expect(reloaded.replicaLoad?.rowsRebuilt).toBe(6);
    expect(reloaded.replica.get("todo_2")).toBeDefined();
    expect(reloaded.replica.get("group_2")).toBeDefined();
  });
});
