/**
 * Content backfill for membership rows naming unknown entities (#475).
 *
 * The module-level tests pin the reconciliation and the log-derived
 * persistence; the client tests pin the automatic triggers — catch-up
 * for a cold member, a live `membership` put for an entity moved into
 * a group.
 */

import { describe, expect, it, vi } from "vitest";
import { createMemoryAdapter } from "@ebbjs/storage/memory";
import { applyEntityAction, createReplica } from "@ebbjs/storage/replica";
import type { Replica } from "@ebbjs/storage/types";
import {
  componentField,
  componentName,
  isComponentUpdate,
  makeHlc,
  type Action,
  type Entity,
} from "@ebbjs/core";

import { createClient } from "../client";
import type { EntityResponse } from "../types";
import {
  collectBackfillCandidates,
  createBackfill,
  snapshotAction,
  toRuntimeEntity,
  type BackfillOptions,
} from "../backfill";
import {
  callApplyAction,
  closingSseResponse,
  entityRow,
  jsonResponse,
  linkRow,
  linkValue,
  openSseResponse,
  platformEntity,
  seedReplicaRow,
  waitFor,
} from "../test-utils";

const HLC = makeHlc(1711036800000);

/** The entity endpoint's shape: a row without the local `exists` bit. */
const asResponse = (entity: Entity): EntityResponse => {
  const { exists: _exists, ...rest } = entity;
  return { ...rest, created_hlc: rest.created_hlc ?? 0 };
};

/** A row as the server knows it, stamped at this fixture's fixed HLC. */
const serverRow = (id: string, model: string, fields: Record<string, unknown>): Entity =>
  entityRow(id, model, fields, { hlc: HLC, createdHlc: HLC, lastGsn: 1 });

/** Seed a row into both the durable store and the replica read path. */
const seedRow = async (
  storage: ReturnType<typeof createMemoryAdapter>,
  replica: Replica,
  row: Entity,
): Promise<void> => {
  await storage.entities.set(row);
  seedReplicaRow(replica, row);
};

/** Seed a placeholder row whose create has not been seen. */
const seedPlaceholder = (replica: Replica, row: Entity): void => {
  const updates = Object.entries(row.data.fields).map(([field, value], index) => ({
    id: `u_placeholder_${index}`,
    subject_id: row.id,
    component: componentName(row.model, field),
    method: "replace" as const,
    data: value,
  }));
  replica.ingest(
    { id: "a_placeholder", actor_id: "a_peer", hlc: HLC, gsn: 1, updates: [] },
    updates,
    1,
  );
};

/** A backfill wired to ingest each appended base into the replica. */
const backfillWith = (
  opts: Omit<BackfillOptions, "onAppended"> & {
    readonly onAppended?: NonNullable<BackfillOptions["onAppended"]>;
  },
): ReturnType<typeof createBackfill> =>
  createBackfill({
    ...opts,
    onAppended: (entry) => {
      opts.replica.ingest(entry.action, entry.added, entry.position);
      opts.onAppended?.(entry);
    },
  });
/** A content `put` as the server would deliver it for a peer's write. */
const putAction = (opts: {
  actionId: string;
  gsn: number;
  entityId: string;
  model: string;
  fields: Record<string, unknown>;
  hlc?: string;
}): Action => {
  const hlc = opts.hlc ?? HLC;
  const updateId = `u_${opts.actionId}`;
  return {
    id: opts.actionId,
    actor_id: "a_peer",
    hlc,
    gsn: opts.gsn,
    updates: Object.entries(opts.fields).map(([key, value]) => ({
      id: `${updateId}_${key}`,
      subject_id: opts.entityId,
      component: componentName(opts.model, key),
      method: "replace" as const,
      data: { value, update_id: `${updateId}_${key}`, hlc },
    })),
  };
};

/** The g_2-scoped membership row a move delivers, without the entity. */
const membershipPut = (opts: {
  membershipId: string;
  entityId: string;
  groupId?: string;
  gsn?: number;
}): Action => {
  const updateId = `u_${opts.membershipId}`;
  return {
    id: `a_${opts.membershipId}`,
    actor_id: "a_peer",
    hlc: HLC,
    gsn: opts.gsn ?? 1,
    updates: [
      {
        id: updateId,
        subject_id: opts.membershipId,
        component: "ebb/membership",
        method: "replace",
        data: {
          value: { entity_id: opts.entityId, group_id: opts.groupId ?? "g_2" },
          update_id: updateId,
          hlc: HLC,
        },
      },
    ],
  };
};

/** A field `patch` delivered by a later write in the entity's new group. */
const patchAction = (opts: {
  actionId: string;
  gsn: number;
  entityId: string;
  model: string;
  fields: Record<string, unknown>;
  hlc?: string;
}): Action => {
  const hlc = opts.hlc ?? makeHlc(1711036800001);
  const updateId = `u_${opts.actionId}`;
  return {
    id: opts.actionId,
    actor_id: "a_peer",
    hlc,
    gsn: opts.gsn,
    updates: Object.entries(opts.fields).map(([key, value]) => ({
      id: `${updateId}_${key}`,
      subject_id: opts.entityId,
      component: componentName(opts.model, key),
      method: "merge" as const,
      data: { value, update_id: `${updateId}_${key}`, hlc },
    })),
  };
};

const maxGsn = (actions: readonly Action[]): number =>
  actions.reduce((max, action) => Math.max(max, action.gsn), 0);

/** Path-dispatching fetch: handshake, catch-up, live stream, entity read. */
const mkClient = (opts: {
  catchUp?: readonly Action[];
  entities?: Record<string, Entity>;
  live?: readonly string[];
}): { client: ReturnType<typeof createClient>; calls: string[] } => {
  const calls: string[] = [];
  const fetchImpl = vi.fn(async (url: string) => {
    calls.push(url);
    if (url.endsWith("/sync/handshake")) {
      return jsonResponse({
        actor_id: "a_self",
        groups: [
          {
            id: "g_2",
            permissions: ["blog_post.*", "ebb/membership.*"],
            cursor_valid: true,
            reason: null,
            cursor: 0,
          },
        ],
      });
    }
    if (url.includes("/sync/groups/")) {
      const actions = opts.catchUp ?? [];
      return jsonResponse(actions, {
        "stream-next-offset": String(maxGsn(actions)),
        "stream-up-to-date": "true",
      });
    }
    if (url.includes("/sync/live")) {
      return opts.live === undefined ? openSseResponse() : closingSseResponse([...opts.live]);
    }
    if (url.includes("/entities/")) {
      const id = decodeURIComponent(url.split("/entities/")[1] ?? "");
      const entity = opts.entities?.[id];
      if (entity === undefined) return new Response("not found", { status: 404 });
      return jsonResponse(entity);
    }
    return jsonResponse({});
  }) as unknown as typeof fetch;

  const client = createClient({
    serverUrl: "http://localhost:4000",
    actorId: "a_self",
    fetchImpl,
  });
  return { client, calls };
};

const dataEvent = (action: Action): string => `event: data\ndata: ${JSON.stringify(action)}\n\n`;

describe("collectBackfillCandidates", () => {
  it("names referenced entities the cache does not hold", async () => {
    const storage = createMemoryAdapter();
    const replica = createReplica();
    await seedRow(
      storage,
      replica,
      platformEntity("eg_1", "membership", { entity_id: "post_1", group_id: "g_2" }),
    );
    await seedRow(
      storage,
      replica,
      platformEntity("eg_2", "membership", { entity_id: "post_2", group_id: "g_2" }),
    );
    await seedRow(storage, replica, serverRow("post_2", "blog_post", { title: "known" }));
    // A tombstone is a known entity, not a backfill candidate.
    const live = serverRow("post_3", "blog_post", {});
    await seedRow(storage, replica, live);
    await seedRow(storage, replica, { ...live, deleted_hlc: HLC });

    expect(await collectBackfillCandidates(replica)).toEqual(["post_1"]);
  });

  it("names a present placeholder whose create has not been seen", async () => {
    const storage = createMemoryAdapter();
    const replica = createReplica();
    await seedRow(
      storage,
      replica,
      platformEntity("eg_1", "membership", { entity_id: "post_1", group_id: "g_2" }),
    );
    // A later component write materialized the row without its base.
    const placeholder = {
      ...serverRow("post_1", "blog_post", { title: "late" }),
      exists: false,
    };
    await storage.entities.set(placeholder);
    seedPlaceholder(replica, placeholder);

    expect(await collectBackfillCandidates(replica)).toEqual(["post_1"]);
  });
});

describe("snapshotAction", () => {
  it("opens with the row's create, stamped with its own creation time", () => {
    const entity = {
      ...serverRow("post_1", "blog_post", { title: "Hello" }),
      created_hlc: makeHlc(1711036800001),
      updated_hlc: makeHlc(1711036800009),
      last_gsn: 7,
    };

    const action = snapshotAction(entity);

    expect(action.updates[0]).toEqual({
      id: expect.stringMatching(/\$create$/),
      subject_id: "post_1",
      model: "blog_post",
      method: "create",
      hlc: entity.created_hlc,
      data: null,
    });
    expect(action.updates.slice(1).map((update) => update.method)).toEqual(["replace"]);
    expect(action.gsn).toBe(7);
    expect(action.hlc).toBe(entity.updated_hlc);
  });

  it("is one create for a row with no components", () => {
    const action = snapshotAction(serverRow("post_1", "blog_post", {}));

    expect(action.updates).toHaveLength(1);
    expect(action.updates[0]).toMatchObject({
      subject_id: "post_1",
      model: "blog_post",
      method: "create",
      data: null,
    });
  });

  it("falls back to the row's updated time when it carries no creation time", () => {
    const entity = { ...serverRow("post_1", "blog_post", {}), created_hlc: null };

    expect(snapshotAction(entity).updates[0]).toMatchObject({
      method: "create",
      hlc: entity.updated_hlc,
    });
  });
  it("carries the canonical envelopes verbatim under the entity's true gsn", () => {
    const entity = serverRow("post_1", "blog_post", { title: "Hello" });
    const action = snapshotAction(entity);

    expect(action.gsn).toBe(entity.last_gsn);
    expect(action.hlc).toBe(entity.updated_hlc);
    const components = action.updates.filter(isComponentUpdate);
    expect(components.every((update) => update.method === "replace")).toBe(true);
    expect(
      Object.fromEntries(
        components.map((update) => [componentField(update.component), update.data]),
      ),
    ).toEqual(entity.data.fields);
  });
});

describe("createBackfill", () => {
  it("reports a read failure only while the caller is still there", async () => {
    const storage = createMemoryAdapter();
    const replica = createReplica();
    await seedRow(
      storage,
      replica,
      platformEntity("eg_1", "membership", { entity_id: "post_1", group_id: "g_2" }),
    );
    const reported: unknown[] = [];
    let attempts = 0;
    let cancelled = false;
    const backfill = backfillWith({
      storage,
      replica,
      fetchEntity: async () => {
        attempts += 1;
        throw new Error("connection reset");
      },
      onError: (error) => reported.push(error),
      isCancelled: () => cancelled,
    });

    await backfill.run();
    expect(reported).toHaveLength(1);

    // A pass a teardown interrupted has nothing to report: the read failed for
    // the one reason the caller already knows. The read still happens, so this
    // is the reporting that changed, not the work.
    reported.length = 0;
    cancelled = true;
    await backfill.run();
    expect(attempts).toBe(2);
    expect(reported).toEqual([]);
  });

  it("materializes a fetched zero-component base as a live row, once", async () => {
    const storage = createMemoryAdapter();
    const replica = createReplica();
    await seedRow(
      storage,
      replica,
      platformEntity("eg_1", "membership", { entity_id: "post_1", group_id: "g_2" }),
    );
    let fetches = 0;
    const backfill = backfillWith({
      storage,
      replica,
      fetchEntity: async () => {
        fetches += 1;
        return asResponse(serverRow("post_1", "blog_post", {}));
      },
    });

    await backfill.run();
    await backfill.run();

    // The create is the whole base, so the row is no longer a candidate.
    expect(fetches).toBe(1);
    const row = await storage.entities.get("post_1");
    expect(row).toMatchObject({ exists: true, data: { fields: {} } });
    expect(row?.created_hlc).toBe(HLC);
    expect(await storage.actions.getForEntity("post_1")).toHaveLength(1);
    expect(backfill.pending.get()).toEqual([]);
  });

  it("keeps the server's creation time through the round trip, not the base's position", async () => {
    const storage = createMemoryAdapter();
    const replica = createReplica();
    await seedRow(
      storage,
      replica,
      platformEntity("eg_1", "membership", { entity_id: "post_1", group_id: "g_2" }),
    );
    const createdAt = makeHlc(1711036800001);
    const backfill = backfillWith({
      storage,
      replica,
      fetchEntity: async () =>
        asResponse({
          ...serverRow("post_1", "blog_post", { title: "Hello" }),
          created_hlc: createdAt,
          updated_hlc: makeHlc(1711036800009),
          last_gsn: 9,
        }),
    });

    await backfill.run();

    const row = await storage.entities.get("post_1");
    expect(row?.created_hlc).toBe(createdAt);
    expect(row?.updated_hlc).toBe(makeHlc(1711036800009));
  });

  it("writes a fetched entity as a snapshot that survives a log replay", async () => {
    const storage = createMemoryAdapter();
    const replica = createReplica();
    await seedRow(
      storage,
      replica,
      platformEntity("eg_1", "membership", { entity_id: "post_1", group_id: "g_2" }),
    );
    const fetches: string[] = [];
    const backfill = backfillWith({
      storage,
      replica,
      fetchEntity: async (entityId) => {
        fetches.push(entityId);
        return asResponse(serverRow("post_1", "blog_post", { title: "Hello" }));
      },
    });

    await backfill.run();

    expect(fetches).toEqual(["post_1"]);
    expect((await storage.entities.get("post_1"))?.data.fields.title?.value).toBe("Hello");
    // The synthetic base carries the fetched entity's true gsn.
    const logged = await storage.actions.getForEntity("post_1");
    expect(logged[0]?.gsn).toBe(1);

    // A fresh fold of the durable log reconstructs the same row.
    let folded: Entity | null = null;
    for (const action of logged) folded = applyEntityAction(folded, "post_1", action);
    expect((folded as Entity | null)?.data.fields.title?.value).toBe("Hello");
  });

  it("leaves an absent entity absent and appends nothing", async () => {
    const storage = createMemoryAdapter();
    const replica = createReplica();
    await seedRow(
      storage,
      replica,
      platformEntity("eg_1", "membership", { entity_id: "post_1", group_id: "g_2" }),
    );
    const backfill = backfillWith({ storage, replica, fetchEntity: async () => null });

    await backfill.run();

    expect(await storage.entities.get("post_1")).toBeNull();
    expect(await storage.actions.getForEntity("post_1")).toEqual([]);
  });

  it("keeps a local row that lands while the read is in flight", async () => {
    const storage = createMemoryAdapter();
    const replica = createReplica();
    await seedRow(
      storage,
      replica,
      platformEntity("eg_1", "membership", { entity_id: "post_1", group_id: "g_2" }),
    );
    let release: ((entity: EntityResponse) => void) | undefined;
    const backfill = backfillWith({
      storage,
      replica,
      fetchEntity: () =>
        new Promise<EntityResponse>((resolve) => {
          release = resolve;
        }),
    });

    const run = backfill.run();
    await waitFor(() => backfill.pending.get().includes("post_1"));
    await seedRow(storage, replica, serverRow("post_1", "blog_post", { title: "Local" }));
    release?.(asResponse(serverRow("post_1", "blog_post", { title: "Server" })));
    await run;

    expect((await storage.entities.get("post_1"))?.data.fields.title?.value).toBe("Local");
    expect(await storage.actions.getForEntity("post_1")).toEqual([]);
  });

  it("treats a fetched tombstone as absent", async () => {
    const storage = createMemoryAdapter();
    const replica = createReplica();
    await seedRow(
      storage,
      replica,
      platformEntity("eg_1", "membership", { entity_id: "post_1", group_id: "g_2" }),
    );
    const backfill = backfillWith({
      storage,
      replica,
      fetchEntity: async () =>
        asResponse({ ...serverRow("post_1", "blog_post", {}), deleted_hlc: HLC }),
    });

    await backfill.run();

    expect(await storage.entities.get("post_1")).toBeNull();
    expect(await storage.actions.getForEntity("post_1")).toEqual([]);
  });

  it("publishes the in-flight ids and drains them", async () => {
    const storage = createMemoryAdapter();
    const replica = createReplica();
    await seedRow(
      storage,
      replica,
      platformEntity("eg_1", "membership", { entity_id: "post_1", group_id: "g_2" }),
    );
    let release: ((entity: EntityResponse) => void) | undefined;
    const backfill = backfillWith({
      storage,
      replica,
      fetchEntity: () =>
        new Promise<EntityResponse>((resolve) => {
          release = resolve;
        }),
    });

    const run = backfill.run();
    await waitFor(() => backfill.pending.get().includes("post_1"));
    release?.(asResponse(serverRow("post_1", "blog_post", { title: "Hello" })));
    await run;

    expect(backfill.pending.get()).toEqual([]);
    expect((await storage.entities.get("post_1"))?.data.fields.title?.value).toBe("Hello");
  });
});

describe("toRuntimeEntity", () => {
  it("stringifies the numeric HLCs the JSON endpoint emits", () => {
    const entity = toRuntimeEntity({
      id: "post_1",
      model: "blog_post",
      data: {
        fields: { title: { value: "Hi", update_id: "u_1", hlc: 1700000000001 } },
      },
      created_hlc: 1700000000001,
      updated_hlc: 1700000000002,
      deleted_hlc: null,
      last_gsn: 3,
    });

    expect(entity.updated_hlc).toBe("1700000000002");
    expect((entity.data.fields.title as { hlc?: string }).hlc).toBe("1700000000001");
  });
});

describe("client backfill (#475)", () => {
  it("backfills an entity moved into a group the member can read", async () => {
    const entity = serverRow("post_1", "blog_post", { title: "Hello" });
    const { client } = mkClient({ entities: { post_1: entity } });
    await callApplyAction(
      client,
      membershipPut({ membershipId: "eg_1", entityId: "post_1" }),
      "g_2",
    );
    expect(await client.readLocalEntity("post_1")).toBeNull();

    await client.backfill();

    expect((await client.readLocalEntity("post_1"))?.data.fields.title?.value).toBe("Hello");
  });

  it("backfills after catch-up delivers membership rows for unknown entities", async () => {
    const entities = {
      post_1: serverRow("post_1", "blog_post", { title: "One" }),
      post_2: serverRow("post_2", "blog_post", { title: "Two" }),
    };
    const { client } = mkClient({
      catchUp: [
        membershipPut({ membershipId: "eg_1", entityId: "post_1", gsn: 1 }),
        membershipPut({ membershipId: "eg_2", entityId: "post_2", gsn: 2 }),
      ],
      entities,
    });

    const unsubscribe = client.subscribe(["g_2"], 0, () => undefined);
    await waitFor(async () => (await client.readLocalEntity("post_1")) !== null);
    await waitFor(async () => (await client.readLocalEntity("post_2")) !== null);

    expect((await client.readLocalEntity("post_1"))?.data.fields.title?.value).toBe("One");
    expect((await client.readLocalEntity("post_2"))?.data.fields.title?.value).toBe("Two");
    unsubscribe();
  });

  it("backfills on a live membership put", async () => {
    const entity = serverRow("post_1", "blog_post", { title: "Live" });
    const { client } = mkClient({
      entities: { post_1: entity },
      live: [dataEvent(membershipPut({ membershipId: "eg_1", entityId: "post_1" }))],
    });

    const unsubscribe = client.subscribe(["g_2"], 0, () => undefined);
    await waitFor(async () => (await client.readLocalEntity("post_1")) !== null);

    expect((await client.readLocalEntity("post_1"))?.data.fields.title?.value).toBe("Live");
    unsubscribe();
  });

  it("survives a patch delivered before the backfill read", async () => {
    const entity = serverRow("post_1", "blog_post", { title: "Patched" });
    const { client } = mkClient({ entities: { post_1: entity } });
    await callApplyAction(
      client,
      membershipPut({ membershipId: "eg_1", entityId: "post_1", gsn: 1 }),
      "g_2",
    );
    await callApplyAction(
      client,
      patchAction({
        actionId: "act_patch",
        gsn: 2,
        entityId: "post_1",
        model: "blog_post",
        fields: { title: "Patched" },
      }),
      "g_2",
    );

    await client.backfill();

    expect((await client.readLocalEntity("post_1"))?.data.fields.title?.value).toBe("Patched");
  });

  it("does not resurrect an entity the server reports absent", async () => {
    const { client } = mkClient({ entities: {} });
    await callApplyAction(
      client,
      membershipPut({ membershipId: "eg_1", entityId: "post_1" }),
      "g_2",
    );

    await client.backfill();

    expect(await client.readLocalEntity("post_1")).toBeNull();
    expect(await client.storage.actions.getForEntity("post_1")).toEqual([]);
  });

  it("does not re-fetch an entity that already has a local row", async () => {
    const entity = serverRow("post_1", "blog_post", { title: "Local" });
    const { client, calls } = mkClient({ entities: { post_1: entity } });
    await callApplyAction(
      client,
      membershipPut({ membershipId: "eg_1", entityId: "post_1" }),
      "g_2",
    );
    await client.storage.entities.set(entity);
    seedReplicaRow(client.replica, entity);

    await client.backfill();

    expect(calls.some((url) => url.includes("/entities/post_1"))).toBe(false);
    expect((await client.readLocalEntity("post_1"))?.data.fields.title?.value).toBe("Local");
  });
});

describe("snapshot content merges under later writes", () => {
  it("lets a newer patch win over the backfilled base", async () => {
    const storage = createMemoryAdapter();
    const replica = createReplica();
    await seedRow(
      storage,
      replica,
      platformEntity("eg_1", "membership", { entity_id: "post_1", group_id: "g_2" }),
    );
    const backfill = backfillWith({
      storage,
      replica,
      fetchEntity: async () => asResponse(serverRow("post_1", "blog_post", { title: "Base" })),
    });
    await backfill.run();

    const newer = putAction({
      actionId: "act_newer",
      gsn: 5,
      entityId: "post_1",
      model: "blog_post",
      fields: { title: "Newer" },
      hlc: makeHlc(1711036800001),
    });
    await storage.actions.append(newer);

    expect((await storage.entities.get("post_1"))?.data.fields.title?.value).toBe("Newer");
  });
});

/**
 * #789: a link is delivered exactly where its source row is. A source that
 * moves G1 → G2 therefore carries its edges into G2, and a peer that missed one
 * recovers it by backfilling the source — never by fetching an edge of its own,
 * because an edge has no row to fetch.
 */
describe("#789 — a link arrives with its source", () => {
  const bodyEdge = [{ as: "body", type: "blog_post", targetId: "doc_1" }] as const;

  /** The source row as the server holds it: its fields and its edge keys. */
  const sourceRow = (): Entity => linkRow("post_1", "blog_post", bodyEdge, { title: "Parent" });

  /** A catch-up write carrying a row's `ebb/link` component, as its scope does. */
  const linkCatchUp = (gsn: number): Action => {
    const updateId = "u_catchup_link";
    return {
      id: "a_catchup_link",
      actor_id: "a_peer",
      hlc: HLC,
      gsn,
      updates: [
        {
          id: updateId,
          subject_id: "post_1",
          component: "ebb/link",
          method: "merge",
          data: linkValue(bodyEdge, updateId, HLC),
        },
      ],
    };
  };

  it("backfills the edge with the source row a peer missed", async () => {
    const { client } = mkClient({ entities: { post_1: sourceRow() } });
    // The source moved into g_2: the peer holds its membership row, not the row.
    await callApplyAction(
      client,
      membershipPut({ membershipId: "eg_1", entityId: "post_1" }),
      "g_2",
    );
    expect(await client.readLocalEntity("post_1")).toBeNull();
    expect(
      client.replica.relationships({ as: "body", type: "blog_post", targetId: "doc_1" }),
    ).toEqual([]);

    await client.backfill();

    // The fetched base carries the edge as the source's own `ebb/link` key, so
    // the replica answers incoming traversal from it.
    expect(await client.readLocalEntity("post_1")).not.toBeNull();
    expect(
      client.replica.relationships({ as: "body", type: "blog_post", targetId: "doc_1" }),
    ).toEqual(["post_1"]);
    expect(
      client.replica.relationships({ as: "body", type: "blog_post", sourceId: "post_1" }),
    ).toEqual(["doc_1"]);
  });

  it("receives the edge by catch-up when the source lands in the new group", async () => {
    // The move's delivery: the membership row for the new group and the source
    // row's edge keys, both scoped by the source's current membership.
    const { client } = mkClient({
      catchUp: [
        membershipPut({ membershipId: "eg_1", entityId: "post_1", gsn: 1 }),
        linkCatchUp(2),
      ],
    });

    const unsubscribe = client.subscribe(["g_2"], 0, () => undefined);
    await waitFor(
      () =>
        client.replica.relationships({
          as: "body",
          type: "blog_post",
          targetId: "doc_1",
        }).length > 0,
    );

    // No entity read was needed: the edge arrived with its source's scope.
    expect(
      client.replica.relationships({ as: "body", type: "blog_post", targetId: "doc_1" }),
    ).toEqual(["post_1"]);
    // The row is still a placeholder until its base arrives, which is a
    // backfill candidate rather than a blind create.
    expect(await collectBackfillCandidates(client.replica)).toEqual(["post_1"]);
    unsubscribe();
  });
});
