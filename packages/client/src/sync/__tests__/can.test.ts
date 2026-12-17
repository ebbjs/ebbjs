/**
 * The read-only permission query (#322). `client.can(...)` answers the
 * same `<type>.<verb>` question the write-path pre-check (#319) answers,
 * so an app can hide or disable a control before attempting a write.
 *
 * The result is a discriminated union: `allowed` / `denied` are
 * decisions; `unknown` (no handshake, an unresolvable entity, or an
 * entity with no local owner) means the server remains the authority and
 * is never folded into `denied`.
 */

import { describe, expect, it } from "vitest";
import { EBB_MODEL_NAME, makeHlc, type Entity } from "@ebbjs/core";
import type { Replica } from "@ebbjs/storage/types";

import { createClient } from "../client";
import { entityRow, linkRow, makeFetchMock, platformEntity, seedReplicaRow } from "../test-utils";

const SERVER_URL = "http://localhost:4000";
const ACTOR_ID = "actor_1";

const handshakeBody = (groups: readonly (readonly [string, string[]])[]): unknown => ({
  actor_id: ACTOR_ID,
  groups: groups.map(([id, permissions]) => ({
    id,
    permissions,
    cursor_valid: true,
    reason: null,
    cursor: 0,
  })),
});

/** Write a row to the durable store and the replica the read paths consult. */
const setRow = async (
  client: {
    readonly storage: { readonly entities: { set(row: Entity): Promise<void> } };
    readonly replica: Replica;
  },
  row: Entity,
): Promise<void> => {
  await client.storage.entities.set(row);
  seedReplicaRow(client.replica, row);
};

/** A client whose `handshake()` reports `groups`. */
const mkClient = async (groups: readonly (readonly [string, string[]])[]) => {
  const { fn, calls } = makeFetchMock([
    {
      body: JSON.stringify(handshakeBody(groups)),
      headers: { "content-type": "application/json" },
    },
    { body: JSON.stringify({ rejected: [] }), headers: { "content-type": "application/json" } },
    { body: JSON.stringify({ rejected: [] }), headers: { "content-type": "application/json" } },
  ]);
  const client = createClient({ serverUrl: SERVER_URL, actorId: ACTOR_ID, fetchImpl: fn });
  await client.handshake();
  return { client, calls };
};

/** A client that has never run `handshake()`. */
const mkPreHandshakeClient = () => {
  const { fn, calls } = makeFetchMock([
    { body: JSON.stringify({ rejected: [] }), headers: { "content-type": "application/json" } },
  ]);
  const client = createClient({ serverUrl: SERVER_URL, actorId: ACTOR_ID, fetchImpl: fn });
  return { client, calls };
};

describe("client.can — global form", () => {
  it("allows an exact grant from the handshake", async () => {
    const { client } = await mkClient([["g_1", ["todo.update"]]]);
    await expect(client.can("todo.update")).resolves.toEqual({
      kind: "allowed",
      groupIds: ["g_1"],
    });
  });

  it("allows a type.* wildcard grant", async () => {
    const { client } = await mkClient([["g_1", ["todo.*"]]]);
    await expect(client.can("todo.delete")).resolves.toEqual({
      kind: "allowed",
      groupIds: ["g_1"],
    });
  });

  it("allows a component permission covered by a grant on the model", async () => {
    const { client } = await mkClient([["g_1", ["note.*"]]]);
    await expect(client.can("note/body.update")).resolves.toEqual({
      kind: "allowed",
      groupIds: ["g_1"],
    });
  });

  it("denies a component outside the grant's subject", async () => {
    const { client } = await mkClient([["g_1", ["note/title.*"]]]);
    await expect(client.can("note/body.update")).resolves.toEqual({
      kind: "denied",
      violation: {
        kind: "missing-permission",
        permissionSubject: "note/body",
        subjectId: "*",
        required: "note/body.update",
        groupIds: ["g_1"],
      },
    });
  });

  it("denies when no actor group grants the permission", async () => {
    const { client } = await mkClient([["g_1", ["todo.update"]]]);
    await expect(client.can("todo.create")).resolves.toEqual({
      kind: "denied",
      violation: {
        kind: "missing-permission",
        permissionSubject: "todo",
        subjectId: "*",
        required: "todo.create",
        groupIds: ["g_1"],
      },
    });
  });

  it("reflects grants from local grant rows, not just the handshake", async () => {
    const { client } = await mkClient([["g_1", []]]);
    await setRow(
      client,
      platformEntity("gm_1", "grant", {
        actor_id: ACTOR_ID,
        group_id: "g_2",
        permissions: ["list.*"],
      }),
    );
    await expect(client.can("list.delete")).resolves.toEqual({
      kind: "allowed",
      groupIds: ["g_1", "g_2"],
    });
  });

  it("ignores another actor's grant rows", async () => {
    const { client } = await mkClient([["g_1", []]]);
    await setRow(
      client,
      platformEntity("gm_1", "grant", {
        actor_id: "actor_2",
        group_id: "g_2",
        permissions: ["list.*"],
      }),
    );
    const result = await client.can("list.delete");
    expect(result.kind).toBe("denied");
  });

  it("reports unknown — not denied — before handshake()", async () => {
    const { client } = mkPreHandshakeClient();
    await expect(client.can("todo.update")).resolves.toEqual({
      kind: "unknown",
      reason: "no-handshake",
    });
  });

  it("denies, rather than reporting unknown, for a handshake with zero groups", async () => {
    // A successful handshake that reports no groups is a known state —
    // the actor holds nothing — so the answer is a definite `denied`.
    const { client } = await mkClient([]);
    await expect(client.can("todo.update")).resolves.toEqual({
      kind: "denied",
      violation: {
        kind: "missing-permission",
        permissionSubject: "todo",
        subjectId: "*",
        required: "todo.update",
        groupIds: [],
      },
    });
  });

  it("throws on a malformed permission string", async () => {
    const { client } = await mkClient([["g_1", ["todo.*"]]]);
    await expect(client.can("todo")).rejects.toBeInstanceOf(TypeError);
    await expect(client.can("todo.frobnicate")).rejects.toBeInstanceOf(TypeError);
  });
});

describe("client.can — per-entity form", () => {
  it("resolves the entity's group set and union-matches", async () => {
    const { client } = await mkClient([
      ["g_1", []],
      ["g_2", ["todo.update"]],
    ]);
    await setRow(client, entityRow("todo_1", "todo", {}));
    await setRow(
      client,
      platformEntity("eg_1", "membership", { entity_id: "todo_1", group_id: "g_1" }),
    );
    await setRow(
      client,
      platformEntity("eg_2", "membership", { entity_id: "todo_1", group_id: "g_2" }),
    );

    await expect(client.can("todo_1", "update")).resolves.toEqual({
      kind: "allowed",
      groupIds: ["g_1", "g_2"],
    });
  });

  it("denies with the missing permission and the consulted groups", async () => {
    const { client } = await mkClient([["g_1", ["todo.update"]]]);
    await setRow(client, entityRow("todo_1", "todo", {}));
    await setRow(
      client,
      platformEntity("eg_1", "membership", { entity_id: "todo_1", group_id: "g_1" }),
    );

    await expect(client.can("todo_1", "delete")).resolves.toEqual({
      kind: "denied",
      violation: {
        kind: "missing-permission",
        permissionSubject: "todo",
        subjectId: "todo_1",
        required: "todo.delete",
        groupIds: ["g_1"],
      },
    });
  });

  it("keeps committed memberships when a row is outside the resident replica scope", async () => {
    const { client } = await mkClient([
      ["g_1", []],
      ["g_2", ["todo.update"]],
    ]);
    await setRow(client, entityRow("todo_1", "todo", {}));
    await setRow(
      client,
      platformEntity("eg_1", "membership", { entity_id: "todo_1", group_id: "g_1" }),
    );
    await setRow(
      client,
      platformEntity("eg_2", "membership", { entity_id: "todo_1", group_id: "g_2" }),
    );
    client.replica.evict(["eg_2"]);

    await expect(client.can("todo_1", "update")).resolves.toEqual({
      kind: "allowed",
      groupIds: ["g_1", "g_2"],
    });
  });

  it("merges a local grant whose row is outside the resident replica scope", async () => {
    const { client } = await mkClient([["g_1", []]]);
    await setRow(client, entityRow("todo_1", "todo", {}));
    await setRow(
      client,
      platformEntity("eg_1", "membership", { entity_id: "todo_1", group_id: "g_2" }),
    );
    await setRow(
      client,
      platformEntity("gm_1", "grant", {
        actor_id: ACTOR_ID,
        group_id: "g_2",
        permissions: ["todo.update"],
      }),
    );
    client.replica.evict(["eg_1", "gm_1"]);

    await expect(client.can("todo_1", "update")).resolves.toEqual({
      kind: "allowed",
      groupIds: ["g_2"],
    });
  });

  it("reads a pending local create and its membership from the local view", async () => {
    const { client } = await mkClient([["g_2", ["todo.update"]]]);
    const hlc = makeHlc(1_711_036_800_000);
    await client.outbox.enqueue({
      id: "act_pending",
      actor_id: ACTOR_ID,
      hlc,
      gsn: 0,
      updates: [
        {
          id: "u_todo_create",
          subject_id: "todo_1",
          model: "todo",
          method: "create",
          hlc,
          data: null,
        },
        {
          id: "u_todo_title",
          subject_id: "todo_1",
          component: "todo/title",
          method: "replace",
          data: { value: "Ship", update_id: "u_todo_title", hlc },
        },
        {
          id: "u_membership_create",
          subject_id: "eg_1",
          model: EBB_MODEL_NAME,
          method: "create",
          hlc,
          data: null,
        },
        {
          id: "u_membership",
          subject_id: "eg_1",
          component: "ebb/membership",
          method: "replace",
          data: { value: { entity_id: "todo_1", group_id: "g_2" }, update_id: "u_m", hlc },
        },
      ],
    });
    expect(await client.storage.entities.get("todo_1")).toBeNull();

    await expect(client.can("todo_1", "update")).resolves.toEqual({
      kind: "allowed",
      groupIds: ["g_2"],
    });
  });

  it("a pending local grant delete removes the grant from the local view before the echo", async () => {
    const { client } = await mkClient([["g_1", []]]);
    await setRow(client, entityRow("todo_1", "todo", {}));
    await setRow(
      client,
      platformEntity("eg_1", "membership", { entity_id: "todo_1", group_id: "g_2" }),
    );
    await setRow(
      client,
      platformEntity("gm_1", "grant", {
        actor_id: ACTOR_ID,
        group_id: "g_2",
        permissions: ["todo.update"],
      }),
    );
    await expect(client.can("todo_1", "update")).resolves.toEqual({
      kind: "allowed",
      groupIds: ["g_2"],
    });

    const hlc = makeHlc(1_711_036_800_002);
    await client.outbox.enqueue({
      id: "act_delete_grant",
      actor_id: ACTOR_ID,
      hlc,
      gsn: 0,
      updates: [{ id: "u_gm_delete", subject_id: "gm_1", method: "delete", data: null }],
    });

    // The tombstone lives in the replica overlay only; the committed store
    // still holds the grant live.
    expect((await client.storage.entities.get("gm_1"))?.deleted_hlc).toBeNull();
    await expect(client.can("todo_1", "update")).resolves.toEqual({
      kind: "denied",
      violation: {
        kind: "missing-permission",
        permissionSubject: "todo",
        subjectId: "todo_1",
        required: "todo.update",
        groupIds: ["g_2"],
      },
    });
  });

  it("accepts an entity-like subject carrying an id", async () => {
    const { client } = await mkClient([["g_1", ["todo.*"]]]);
    await setRow(client, entityRow("todo_1", "todo", {}));
    await setRow(
      client,
      platformEntity("eg_1", "membership", { entity_id: "todo_1", group_id: "g_1" }),
    );

    const result = await client.can({ id: "todo_1" }, "update");
    expect(result.kind).toBe("allowed");
  });

  it("reports unknown for an entity the local store cannot resolve", async () => {
    const { client } = await mkClient([["g_1", ["todo.*"]]]);
    await expect(client.can("todo_missing", "update")).resolves.toEqual({
      kind: "unknown",
      reason: "entity-unknown",
    });
  });

  it("reports unknown for an entity with no local owner", async () => {
    const { client } = await mkClient([["g_1", ["todo.*"]]]);
    await setRow(client, entityRow("todo_1", "todo", {}));
    await expect(client.can("todo_1", "update")).resolves.toEqual({
      kind: "unknown",
      reason: "no-owner",
    });
  });

  it("reports unknown — not denied — before handshake()", async () => {
    const { client } = mkPreHandshakeClient();
    await setRow(client, entityRow("todo_1", "todo", {}));
    await expect(client.can("todo_1", "update")).resolves.toEqual({
      kind: "unknown",
      reason: "no-handshake",
    });
  });
});

describe("client.can — platform model", () => {
  it("checks a group against itself", async () => {
    const { client } = await mkClient([["g_1", ["ebb/group.*"]]]);
    await setRow(client, platformEntity("g_1", "group", { name: "G" }));
    await expect(client.can("g_1", "update")).resolves.toEqual({
      kind: "allowed",
      groupIds: ["g_1"],
    });
  });

  it("checks a grant against its group", async () => {
    const { client } = await mkClient([["g_1", ["ebb/grant.delete"]]]);
    await setRow(
      client,
      platformEntity("gm_1", "grant", { actor_id: "actor_2", group_id: "g_1", permissions: [] }),
    );
    await expect(client.can("gm_1", "delete")).resolves.toEqual({
      kind: "allowed",
      groupIds: ["g_1"],
    });
  });

  it("checks a membership delete against the entity's set", async () => {
    const { client } = await mkClient([["g_2", ["todo.update"]]]);
    await setRow(client, entityRow("todo_1", "todo", {}));
    await setRow(
      client,
      platformEntity("eg_1", "membership", { entity_id: "todo_1", group_id: "g_1" }),
    );
    await setRow(
      client,
      platformEntity("eg_2", "membership", { entity_id: "todo_1", group_id: "g_2" }),
    );
    await expect(client.can("eg_1", "delete")).resolves.toEqual({
      kind: "allowed",
      groupIds: ["g_1", "g_2"],
    });
  });

  it("answers a link write's subject as the source row's own update", async () => {
    // A link is a key of its source row, so the row the edge lives on is the
    // write's subject: `can()` answers its model rule, and the `ebb/link`
    // component subject is what the write path checks against it.
    const { client } = await mkClient([
      ["g_src", ["todo.update"]],
      ["g_tgt", []],
    ]);
    await setRow(
      client,
      linkRow("todo_1", "todo", [{ as: "list", type: "todo", targetId: "list_1" }]),
    );
    await setRow(
      client,
      platformEntity("eg_src", "membership", { entity_id: "todo_1", group_id: "g_src" }),
    );
    await setRow(
      client,
      platformEntity("eg_tgt", "membership", { entity_id: "list_1", group_id: "g_tgt" }),
    );

    await expect(client.can("todo_1", "update")).resolves.toEqual({
      kind: "allowed",
      groupIds: ["g_src"],
    });
  });
});
