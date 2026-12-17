/**
 * The draft verbs a mounted Action reaches (#692): the entity verbs plus the
 * system `membership.update` / `delete` pair.
 *
 * Every test drives `client.actions.<name>`, so the callback, the ordered
 * planner, the committer and the wire shape run as one path; the stub `fetch`
 * records the submitted Action so a test can assert its Updates and their order.
 */

import { describe, expect, it } from "vitest";
import { Type } from "@sinclair/typebox";
import {
  decodeSync,
  EBB_MODEL_NAME,
  isComponentUpdate,
  makeHlc,
  type Action,
  type Entity,
  type Update,
} from "@ebbjs/core";
import { createMemoryAdapter } from "@ebbjs/storage/memory";
import { applyUpdate } from "@ebbjs/storage/replica";
import type { Replica } from "@ebbjs/storage/types";

import { defineComponent, defineModel, e } from "@ebbjs/schema";
import { defineRelationship } from "@ebbjs/schema";
import { defineSchema } from "@ebbjs/schema";
import { defineAction } from "../../schema/action";
import { EntityValidationError } from "@ebbjs/schema";
import { membershipRowId } from "@ebbjs/write";
import { ActionRejectedError } from "@ebbjs/write";
import { ActionResolutionError, type ActionDrafts, type GroupRef } from "../drafts";
import { createClient } from "../client";
import type { Rejection } from "../types";
import {
  entityRow,
  linkRow,
  membershipRow,
  platformEntity,
  rowFields,
  rowsByModel,
  seedReplicaRow,
} from "../test-utils";

const list = defineModel("list", { name: e.string() });
const label = defineModel("label", { name: e.string() });
const todo = defineModel("todo", {
  title: e.string(),
  completed: e.boolean(),
  tags: Type.Array(Type.String()),
});
const profile = defineModel("profile", { name: e.string() });
const note = defineModel("note", {
  title: e.string(),
  draft: defineComponent("note/draft", { text: e.string() }, { optional: true }),
});

const schema = defineSchema({
  models: { todo, list, label, profile, note },
  relationships: {
    todo_list: defineRelationship({ source: todo, target: list, as: "list" }),
    todo_tags: defineRelationship({
      source: todo,
      target: label,
      as: "tags",
      sourceCardinality: "many",
    }),
  },
  version: 1,
});

const patchTodo = defineAction(
  schema,
  ({ todo: todos }, params: { id: string; title: string }): void => {
    todos.update(params.id, { title: params.title });
  },
);

const deleteTodo = defineAction(schema, ({ todo: todos }, params: { id: string }): void => {
  todos.delete(params.id);
});

const createNote = defineAction(
  schema,
  ({ note: notes }, params: { title: string; draft: string }) => {
    const created = notes.create(
      { title: params.title, draft: { text: params.draft } },
      { groups: ["g_1"] },
    );
    return { id: created.id };
  },
);

const dropNoteDraft = defineAction(schema, ({ note: notes }, params: { id: string }): void => {
  notes.drop(params.id, ["draft"]);
});

const duplicateTodo = defineAction(
  schema,
  (
    { todo: todos },
    params: { id: string; at?: "current" | "preSync"; groups?: readonly string[] },
  ) => todos.duplicate(params.id, { at: params.at, groups: params.groups }),
);

const linkTodoList = defineAction(
  schema,
  ({ todo: todos }, params: { id: string; targetId: { readonly id: string } }): void => {
    todos.link(params.id, "list", params.targetId);
  },
);

const unlinkTodoList = defineAction(schema, ({ todo: todos }, params: { id: string }): void => {
  todos.unlink(params.id, "list");
});

const setTodoLabels = defineAction(
  schema,
  ({ todo: todos }, params: { id: string; labels: readonly string[] }): void => {
    todos.setLinks(params.id, "tags", { replace: params.labels });
  },
);

const linkTodoAs = defineAction(
  schema,
  ({ todo: todos }, params: { id: string; as: string; target: string }): void => {
    todos.link(params.id, params.as, params.target);
  },
);

const setTodoLinksAs = defineAction(
  schema,
  ({ todo: todos }, params: { id: string; as: string; targets: readonly string[] }): void => {
    todos.setLinks(params.id, params.as, { replace: params.targets });
  },
);

const unlinkTodoAs = defineAction(
  schema,
  ({ todo: todos }, params: { id: string; as: string }): void => {
    todos.unlink(params.id, params.as);
  },
);

const shareTodo = defineAction(
  schema,
  ({ todo: todos }, params: { id: string; groupId: GroupRef }): void => {
    todos.addToGroup(params.id, params.groupId);
  },
);

const unshareTodo = defineAction(
  schema,
  ({ todo: todos }, params: { id: string; groupId: GroupRef }): void => {
    todos.removeFromGroup(params.id, params.groupId);
  },
);

const setTodoGroups = defineAction(
  schema,
  ({ todo: todos }, params: { id: string; groupIds: readonly string[] }): void => {
    todos.setGroups(params.id, params.groupIds);
  },
);

/** A create and a later patch of the same handle in one callback. */
const createThenPatch = defineAction(schema, ({ todo: todos }) => {
  const created = todos.create({ title: "first", completed: false, tags: [] }, { groups: ["g_1"] });
  todos.update(created.id, { title: "second" });
  return created;
});

/** Two entities shared into different groups in one callback. */
const shareBoth = defineAction(schema, ({ todo: todos }) => {
  todos.addToGroup("todo_1", "g_1");
  todos.addToGroup("todo_2", "g_2");
});

/** A create and a later share of the same handle in one callback. */
const createThenShare = defineAction(schema, ({ todo: todos }, params: { groupId: string }) => {
  const created = todos.create(
    { title: "shared", completed: false, tags: [] },
    { groups: ["g_1"] },
  );
  todos.addToGroup(created.id, params.groupId);
  return created;
});

/** #692: leaving a workspace as one Action — the profile unshare plus the member delete. */
const leaveWorkspace = defineAction(
  schema,
  (
    { profile: profiles, membership },
    params: { profileId: string; groupId: string; memberId: string },
  ): void => {
    profiles.removeFromGroup(params.profileId, params.groupId);
    membership.delete(params.memberId);
  },
);

const demoteMember = defineAction(schema, ({ membership }, params: { memberId: string }): void => {
  membership.update(params.memberId, { permissions: [] });
});

const removeMember = defineAction(schema, ({ membership }, params: { memberId: string }): void => {
  membership.delete(params.memberId);
});

const actions = {
  patchTodo,
  deleteTodo,
  createNote,
  dropNoteDraft,
  duplicateTodo,
  linkTodoList,
  linkTodoAs,
  setTodoLinksAs,
  unlinkTodoAs,
  unlinkTodoList,
  setTodoLabels,
  shareTodo,
  unshareTodo,
  setTodoGroups,
  createThenPatch,
  createThenShare,
  shareBoth,
  leaveWorkspace,
  demoteMember,
  removeMember,
} as const;

interface RecordedRequest {
  readonly url: string;
  readonly body: Uint8Array | undefined;
}

/** Rejections the stub server returns from `POST /sync/actions`. */
interface StubWriteOptions {
  readonly rejectFor?: (submitted: readonly Action[]) => readonly Rejection[];
}

const PERMISSIONS = [
  "todo.*",
  "list.*",
  "label.*",
  "profile.*",
  "note.*",
  "ebb/grant.*",
  "ebb/link.*",
  "ebb/membership.*",
  "ebb/group.*",
];

const jsonResponse = (body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });

/** Stub `fetch` recording request bodies and accepting handshakes / writes. */
const mkFetch = (seen: RecordedRequest[], opts: StubWriteOptions): typeof fetch =>
  (async (url: string, init: RequestInit): Promise<Response> => {
    const body =
      init.body instanceof Uint8Array
        ? init.body
        : typeof init.body === "string"
          ? new TextEncoder().encode(init.body)
          : undefined;
    seen.push({ url, body });
    if (url.endsWith("/sync/handshake")) {
      return jsonResponse({
        actor_id: "actor_1",
        groups: [
          { id: "g_1", permissions: PERMISSIONS, cursor_valid: true, reason: null, cursor: 0 },
          { id: "g_2", permissions: PERMISSIONS, cursor_valid: true, reason: null, cursor: 0 },
          { id: "g_3", permissions: PERMISSIONS, cursor_valid: true, reason: null, cursor: 0 },
          {
            id: "g_personal",
            permissions: PERMISSIONS,
            cursor_valid: true,
            reason: null,
            cursor: 0,
          },
        ],
      });
    }
    if (url.endsWith("/sync/actions")) {
      const submitted = body === undefined ? [] : decodeSync<{ actions: Action[] }>(body).actions;
      return jsonResponse({ rejected: opts.rejectFor?.(submitted) ?? [] });
    }
    return jsonResponse({});
  }) as unknown as typeof fetch;

const replicas = new WeakMap<object, Replica>();

/** Seed a row into the durable store and the replica the draft reads consult. */
const setRow = async (
  storage: ReturnType<typeof createMemoryAdapter>,
  row: Entity,
): Promise<void> => {
  await storage.entities.set(row);
  const replica = replicas.get(storage);
  if (replica !== undefined) seedReplicaRow(replica, row);
};

const mkClient = async (opts: StubWriteOptions = {}) => {
  const storage = createMemoryAdapter();
  const seen: RecordedRequest[] = [];
  const client = createClient({
    serverUrl: "http://localhost:4000",
    actorId: "actor_1",
    storage,
    schema,
    actions,
    fetchImpl: mkFetch(seen, opts),
  });
  replicas.set(storage, client.replica);
  await client.handshake();
  return { client, storage, seen };
};

const actionCalls = (seen: readonly RecordedRequest[]): RecordedRequest[] =>
  seen.filter((request) => request.url.endsWith("/sync/actions"));

const decodeActions = (request: RecordedRequest): readonly Action[] =>
  decodeSync<{ actions: Action[] }>(request.body!).actions;

const submittedActions = (seen: readonly RecordedRequest[]): readonly Action[] =>
  actionCalls(seen).flatMap((request) => decodeActions(request));

const updatesOf = (seen: readonly RecordedRequest[]): Action["updates"] =>
  submittedActions(seen).flatMap((action) => action.updates);

/** A row as a peer's write left it: a field stamp older than the row's create. */
const syncedRow = (id: string, model: string, fields: Record<string, unknown>): Entity =>
  entityRow(id, model, fields, { updateId: "u_src", hlc: makeHlc(5), createdHlc: makeHlc(1) });
const mkMember = (id: string, groupId: string, permissions: readonly string[]): Entity =>
  platformEntity(id, "grant", { group_id: groupId, actor_id: "actor_1", permissions });

/** Seed a `todo` row plus its `membership` memberships. */
const seedTodo = async (
  storage: ReturnType<typeof createMemoryAdapter>,
  id: string,
  fields: Record<string, unknown>,
  groups: readonly string[] = ["g_1"],
): Promise<void> => {
  await setRow(storage, syncedRow(id, "todo", { tags: [], ...fields }));
  for (const [index, groupId] of groups.entries()) {
    await setRow(storage, membershipRow(`eg_${id}_${index}`, id, groupId));
  }
};

describe("drafts — update / delete", () => {
  it("update emits one patch Update for the named entity", async () => {
    const { client, storage, seen } = await mkClient();
    await seedTodo(storage, "todo_1", { title: "Ship", completed: false });

    await client.actions.patchTodo({ id: "todo_1", title: "Renamed" });

    expect(actionCalls(seen)).toHaveLength(1);
    const updates = updatesOf(seen);
    const [row] = rowsByModel(updates, "todo");
    expect(row).toHaveLength(1);
    expect(row![0]).toMatchObject({
      subject_id: "todo_1",
      component: "todo/title",
      method: "merge",
    });
    expect(rowFields(row!)["title"]).toBe("Renamed");
  });

  it("delete emits one delete Update carrying no data", async () => {
    const { client, storage, seen } = await mkClient();
    await seedTodo(storage, "todo_1", { title: "Ship", completed: false });

    await client.actions.deleteTodo({ id: "todo_1" });

    const updates = updatesOf(seen);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ subject_id: "todo_1", method: "delete", data: null });
  });
});

describe("drafts — drop", () => {
  it("emits one drop Update and leaves a row that lost its last component alive", async () => {
    const { client, storage, seen } = await mkClient();
    await setRow(storage, syncedRow("note_1", "note", { draft: { text: "hello" } }));
    await setRow(storage, membershipRow("eg_note_1", "note_1", "g_1"));

    await client.actions.dropNoteDraft({ id: "note_1" });

    const updates = updatesOf(seen);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      subject_id: "note_1",
      component: "note/draft",
      method: "drop",
      data: null,
    });

    const before = (await storage.entities.get("note_1"))!;
    const after = applyUpdate(before, updates[0]!, 1, makeHlc(9))!;
    expect(after.deleted_hlc).toBeNull();
    expect(after.exists).toBe(true);
    expect(after.data.fields).toEqual({});
  });

  it("sees and drops a component of a pending-created row before its echo", async () => {
    const { client, storage, seen } = await mkClient();
    const created = await client.actions.createNote({ title: "New", draft: "hello" });
    // The create is only in the replica overlay; the committed store has no
    // row for it yet.
    expect(await storage.entities.get(created.id)).toBeNull();
    expect((await client.readLocalEntity(created.id))?.data.fields.title?.value).toBe("New");
    const before = actionCalls(seen).length;

    await client.actions.dropNoteDraft({ id: created.id });

    const calls = actionCalls(seen);
    expect(calls).toHaveLength(before + 1);
    const submitted = decodeActions(calls.at(-1)!);
    expect(submitted).toHaveLength(1);
    expect(submitted[0]!.updates).toHaveLength(1);
    expect(submitted[0]!.updates[0]).toMatchObject({
      subject_id: created.id,
      component: "note/draft",
      method: "drop",
      data: null,
    });
    expect(await storage.entities.get(created.id)).toBeNull();
  });

  it("refuses a drop of a row the replica cannot see", async () => {
    const { client, seen } = await mkClient();

    const error = await client.actions
      .dropNoteDraft({ id: "note_missing" })
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(ActionResolutionError);
    expect((error as Error).message).toContain("note_missing");
    expect(actionCalls(seen)).toHaveLength(0);
  });
});

describe("drafts — duplicate", () => {
  it("hydrates the durable replica before resolving a cold action's reads", async () => {
    const storage = createMemoryAdapter();
    await seedTodo(storage, "todo_1", { title: "Ship", completed: false }, ["g_1"]);
    const seen: RecordedRequest[] = [];
    const client = createClient({
      serverUrl: "http://localhost:4000",
      actorId: "actor_1",
      storage,
      schema,
      actions,
      fetchImpl: mkFetch(seen, {}),
    });

    await client.actions.duplicateTodo({ id: "todo_1" });

    const memberships = rowsByModel(updatesOf(seen), "membership");
    expect(memberships.map((row) => rowFields(row)["group_id"])).toEqual(["g_1"]);
  });

  it("copies the live row onto the handle id and defaults to the source's groups", async () => {
    const { client, storage, seen } = await mkClient();
    await seedTodo(storage, "todo_1", { title: "Ship", completed: true }, ["g_1", "g_2"]);

    const copy = await client.actions.duplicateTodo({ id: "todo_1" });

    expect(actionCalls(seen)).toHaveLength(1);
    const updates = updatesOf(seen);
    const [row] = rowsByModel(updates, "todo");
    expect(copy.id).toMatch(/^e_/);
    expect(row![0]).toMatchObject({ subject_id: copy.id, method: "create", model: "todo" });
    expect(row!.slice(1).every((update) => update.method === "replace")).toBe(true);
    expect(rowFields(row!)).toMatchObject({ title: "Ship", completed: true, tags: [] });
    // Verbatim stamps: the copy is a snapshot of the source's merge state,
    // not a re-stamped write.
    const title = row!.find(
      (update) => isComponentUpdate(update) && update.component === "todo/title",
    )!;
    expect(title.method).not.toBe("delete");
    expect((title.data as { update_id: string }).update_id).toBe("u_src");

    const memberships = rowsByModel(updates, "membership");
    expect(memberships).toHaveLength(2);
    expect(memberships.every((row) => rowFields(row)["entity_id"] === copy.id)).toBe(true);
    expect(memberships.map((row) => rowFields(row)["group_id"]).sort()).toEqual(["g_1", "g_2"]);
  });

  it("honors explicit groups over the source's live set", async () => {
    const { client, storage, seen } = await mkClient();
    await seedTodo(storage, "todo_1", { title: "Ship", completed: false });

    await client.actions.duplicateTodo({ id: "todo_1", groups: ["g_2"] });

    const memberships = rowsByModel(updatesOf(seen), "membership");
    expect(memberships.map((row) => rowFields(row)["group_id"])).toEqual(["g_2"]);
  });
});

/** The `ebb/link` Update a draft relationship verb submits. */
const linkUpdate = (updates: Action["updates"]): Update => {
  const update = updates.find(
    (entry) => isComponentUpdate(entry) && entry.component === "ebb/link",
  );
  if (update === undefined) throw new Error("expected an ebb/link update");
  return update;
};

/** The target leaves one link Update carries at `(as, type)`. */
const linkLeaves = (
  update: Update,
  as: string,
  type: string,
): Readonly<Record<string, { readonly value: unknown }>> => {
  const data = update.data as {
    map: Record<string, { map: Record<string, { map: Record<string, { value: unknown }> }> }>;
  };
  return data.map[as]?.map[type]?.map ?? {};
};

describe("drafts — link / unlink / setLinks", () => {
  it("link merges one presence key on the source row", async () => {
    const { client, storage, seen } = await mkClient();
    await seedTodo(storage, "todo_1", { title: "Ship", completed: false }, ["g_1", "g_2"]);

    await client.actions.linkTodoList({ id: "todo_1", targetId: { id: "list_9" } });

    const updates = updatesOf(seen);
    expect(updates).toHaveLength(1);
    const link = linkUpdate(updates);
    expect(link).toMatchObject({ subject_id: "todo_1", component: "ebb/link", method: "merge" });
    expect(linkLeaves(link, "list", "todo")).toMatchObject({ list_9: { value: true } });
    // The source's memberships scope the edge; they are not membership writes.
    expect(rowsByModel(updates, "membership")).toEqual([]);
  });

  it("unlink tombstones the live key on the source row", async () => {
    const { client, storage, seen } = await mkClient();
    await setRow(
      storage,
      linkRow("todo_1", "todo", [{ as: "list", type: "todo", targetId: "list_1" }], {
        title: "Ship",
        completed: false,
        tags: [],
      }),
    );

    await client.actions.unlinkTodoList({ id: "todo_1" });

    const updates = updatesOf(seen);
    expect(updates).toHaveLength(1);
    const link = linkUpdate(updates);
    expect(link).toMatchObject({ subject_id: "todo_1", method: "merge" });
    expect(linkLeaves(link, "list", "todo")).toMatchObject({ list_1: { value: null } });
  });

  it("unlink with no live edge is a no-op with no submitted Action", async () => {
    const { client, storage, seen } = await mkClient();
    await seedTodo(storage, "todo_1", { title: "Ship", completed: false });

    await client.actions.unlinkTodoList({ id: "todo_1" });

    expect(actionCalls(seen)).toHaveLength(0);
  });

  it("a one-cardinality move is one Update carrying the tombstone and the presence", async () => {
    const { client, storage, seen } = await mkClient();
    await setRow(
      storage,
      linkRow("todo_1", "todo", [{ as: "list", type: "todo", targetId: "list_1" }], {
        title: "Ship",
        completed: false,
        tags: [],
      }),
    );

    await client.actions.linkTodoList({ id: "todo_1", targetId: { id: "list_2" } });

    const updates = updatesOf(seen);
    expect(updates).toHaveLength(1);
    expect(linkLeaves(linkUpdate(updates), "list", "todo")).toMatchObject({
      list_1: { value: null },
      list_2: { value: true },
    });
  });

  it("setLinks diffs the set against the live targets, one Update per changed key", async () => {
    const { client, storage, seen } = await mkClient();
    await setRow(
      storage,
      linkRow("todo_1", "todo", [{ as: "tags", type: "todo", targetId: "label_1" }], {
        title: "Ship",
        completed: false,
        tags: [],
      }),
    );

    await client.actions.setTodoLabels({ id: "todo_1", labels: ["label_1", "label_2"] });

    const updates = updatesOf(seen);
    // The live target stays untouched; only the added key is written.
    expect(updates).toHaveLength(1);
    expect(linkLeaves(linkUpdate(updates), "tags", "todo")).toMatchObject({
      label_2: { value: true },
    });
  });

  it("refuses a replace on a row the local store cannot see, while link still resolves", async () => {
    const { client, seen } = await mkClient();

    const refusal = await client.actions
      .setTodoLabels({ id: "todo_missing", labels: ["label_1"] })
      .catch((err: unknown) => err);

    // A replace names the whole set, so without the live edges it would leave
    // whatever it cannot see behind; an add names only the key it writes.
    expect(refusal).toBeInstanceOf(EntityValidationError);
    expect((refusal as Error).message).toContain("todo_missing");
    expect(actionCalls(seen)).toHaveLength(0);

    await client.actions.linkTodoList({ id: "todo_missing", targetId: { id: "list_1" } });

    expect(actionCalls(seen)).toHaveLength(1);
    expect(linkLeaves(linkUpdate(updatesOf(seen)), "list", "todo")).toMatchObject({
      list_1: { value: true },
    });
  });

  it("setLinks tombstones the keys the new set drops", async () => {
    const { client, storage, seen } = await mkClient();
    await setRow(
      storage,
      linkRow(
        "todo_1",
        "todo",
        [
          { as: "tags", type: "todo", targetId: "label_1" },
          { as: "tags", type: "todo", targetId: "label_2" },
        ],
        { title: "Ship", completed: false, tags: [] },
      ),
    );

    await client.actions.setTodoLabels({ id: "todo_1", labels: ["label_3"] });

    const written = updatesOf(seen).map((update) => linkLeaves(update, "tags", "todo"));
    const added = written.flatMap((leaves) =>
      Object.entries(leaves)
        .filter(([, leaf]) => leaf.value === true)
        .map(([targetId]) => targetId),
    );
    const removed = written.flatMap((leaves) =>
      Object.entries(leaves)
        .filter(([, leaf]) => leaf.value === null)
        .map(([targetId]) => targetId),
    );
    expect(added).toEqual(["label_3"]);
    expect(removed.sort()).toEqual(["label_1", "label_2"]);
  });
});

describe("drafts — addToGroup / removeFromGroup / setGroups", () => {
  it("addToGroup of a group the entity already holds emits nothing", async () => {
    const { client, storage, seen } = await mkClient();
    await seedTodo(storage, "todo_1", { title: "Ship", completed: false }, ["g_1"]);

    await client.actions.shareTodo({ id: "todo_1", groupId: { id: "g_1" } });

    expect(actionCalls(seen)).toHaveLength(0);
  });

  it("removeFromGroup without a local membership row refuses before the wire", async () => {
    const { client, storage, seen } = await mkClient();
    await seedTodo(storage, "todo_1", { title: "Ship", completed: false }, ["g_1"]);

    const error = await client.actions
      .unshareTodo({ id: "todo_1", groupId: "g_2" })
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(EntityValidationError);
    expect(actionCalls(seen)).toHaveLength(0);
  });

  it("setGroups emits only the delta: one put per added group, one delete per dropped row", async () => {
    const { client, storage, seen } = await mkClient();
    await seedTodo(storage, "todo_1", { title: "Ship", completed: false }, ["g_1", "g_2"]);

    await client.actions.setTodoGroups({ id: "todo_1", groupIds: ["g_2", "g_3"] });

    const updates = updatesOf(seen);
    const rows = rowsByModel(updates, "membership");
    expect(rows).toHaveLength(1);
    const added = rows[0]!;
    expect(added[0]!.subject_id).toBe(membershipRowId("todo_1", "g_3"));
    expect(rowFields(added)).toMatchObject({ entity_id: "todo_1", group_id: "g_3" });
    const deleted = updates.find((update) => update.method === "delete")!;
    // The row the local view knows, not the derived id: the delete names
    // the row to remove, and carries nothing else on the wire.
    expect(deleted).toMatchObject({ subject_id: "eg_todo_1_0", method: "delete", data: null });
  });

  it("refuses the built-in groups accessor and an undeclared accessor before the wire", async () => {
    const { client, seen } = await mkClient();

    for (const as of ["groups", "bogus"]) {
      await expect(
        client.actions.linkTodoAs({ id: "todo_1", as, target: "list_1" }),
      ).rejects.toBeInstanceOf(EntityValidationError);
      await expect(
        client.actions.setTodoLinksAs({ id: "todo_1", as, targets: ["list_1"] }),
      ).rejects.toBeInstanceOf(EntityValidationError);
      await expect(client.actions.unlinkTodoAs({ id: "todo_1", as })).rejects.toBeInstanceOf(
        EntityValidationError,
      );
    }
    expect(actionCalls(seen)).toHaveLength(0);
  });

  it("spans groups across entities in one Action", async () => {
    const { client, seen } = await mkClient();

    await client.actions.shareBoth();

    expect(actionCalls(seen)).toHaveLength(1);
    const memberships = rowsByModel(updatesOf(seen), "membership");
    expect(new Set(memberships.map((row) => row[0]!.subject_id)).size).toBe(2);
    expect(memberships.map((row) => rowFields(row)["group_id"]).sort()).toEqual(["g_1", "g_2"]);
  });

  it("refuses removing the entity's last membership before any network call", async () => {
    const { client, storage, seen } = await mkClient();
    await seedTodo(storage, "todo_1", { title: "Ship", completed: false }, ["g_1"]);

    const error = await client.actions
      .unshareTodo({ id: "todo_1", groupId: "g_1" })
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(ActionRejectedError);
    expect((error as ActionRejectedError).rejections.map((rejection) => rejection.reason)).toEqual([
      "last_membership",
    ]);
    expect(actionCalls(seen)).toHaveLength(0);
  });

  it("re-shares a group under the id derived from the (entity, group) pair", async () => {
    const { client, storage, seen } = await mkClient();
    await seedTodo(storage, "todo_1", { title: "Ship", completed: false }, ["g_1", "g_2"]);

    await client.actions.unshareTodo({ id: "todo_1", groupId: "g_1" });
    await client.actions.shareTodo({ id: "todo_1", groupId: "g_1" });

    const puts = updatesOf(seen).filter(
      (update) => isComponentUpdate(update) && update.component === "ebb/membership",
    );
    // Derived, not the deleted row's id, so a second device sharing the same
    // pair converges on this one row.
    expect(puts.map((update) => update.subject_id)).toEqual([membershipRowId("todo_1", "g_1")]);
    // The derivation has to stay unambiguous for ids containing ids of their own.
    expect(membershipRowId("a_b", "c")).not.toBe(membershipRowId("a", "b_c"));
  });

  it("refuses a malformed or empty group set before any network call", async () => {
    const { client, seen } = await mkClient();

    for (const attempt of [
      () => client.actions.shareTodo({ id: "todo_1", groupId: 42 as never }),
      () => client.actions.setTodoGroups({ id: "todo_1", groupIds: [42 as never] }),
      () => client.actions.setTodoGroups({ id: "todo_1", groupIds: [] }),
    ]) {
      await expect(attempt()).rejects.toBeInstanceOf(EntityValidationError);
    }
    expect(actionCalls(seen)).toHaveLength(0);
  });
});

describe("drafts — membership.update / membership.delete", () => {
  it("patches a member row while another capable member remains", async () => {
    const { client, storage, seen } = await mkClient();
    await setRow(storage, mkMember("gm_1", "g_1", ["profile.*"]));
    await setRow(storage, mkMember("gm_2", "g_1", ["ebb/grant.*"]));

    await client.actions.demoteMember({ memberId: "gm_1" });

    const updates = updatesOf(seen);
    const [row] = rowsByModel(updates, "grant");
    expect(row).toHaveLength(1);
    // A grant is one atomic value, so a permission patch rewrites the value.
    expect(row![0]).toMatchObject({
      subject_id: "gm_1",
      component: "ebb/grant",
      method: "replace",
    });
    expect(rowFields(row!)["actor_id"]).toBe("actor_1");
    expect(rowFields(row!)["permissions"]).toEqual([]);
  });

  it("leaveWorkspace removes the profile membership and the member row in one Action", async () => {
    const { client, storage, seen } = await mkClient();
    await setRow(storage, syncedRow("profile_1", "profile", { name: "Drew" }));
    await setRow(storage, membershipRow("eg_personal", "profile_1", "g_personal"));
    await setRow(storage, membershipRow("eg_workspace", "profile_1", "g_1"));
    await setRow(storage, mkMember("gm_1", "g_1", ["profile.*"]));
    await setRow(storage, mkMember("gm_2", "g_1", ["ebb/grant.*"]));

    await client.actions.leaveWorkspace({
      profileId: "profile_1",
      groupId: "g_1",
      memberId: "gm_1",
    });

    expect(actionCalls(seen)).toHaveLength(1);
    const updates = updatesOf(seen);
    const membershipDelete = updates.find(
      (update) => update.method === "delete" && update.subject_id === "eg_workspace",
    )!;
    const memberDelete = updates.find(
      (update) => update.method === "delete" && update.subject_id === "gm_1",
    )!;
    expect(membershipDelete.subject_id).toBe("eg_workspace");
    expect(memberDelete).toMatchObject({ subject_id: "gm_1", method: "delete", data: null });
    // Call order carries onto the wire: the unshare precedes the delete.
    expect(updates.indexOf(membershipDelete)).toBeLessThan(updates.indexOf(memberDelete));
  });

  it("membership.update refuses the group's last capable member locally", async () => {
    const { client, storage, seen } = await mkClient();
    await setRow(storage, mkMember("gm_1", "g_1", ["ebb/grant.*"]));

    const error = await client.actions
      .demoteMember({ memberId: "gm_1" })
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(ActionRejectedError);
    expect((error as ActionRejectedError).rejections.map((rejection) => rejection.reason)).toEqual([
      "last_grant",
    ]);
    expect(actionCalls(seen)).toHaveLength(0);
  });

  it("membership.delete refuses the group's last capable member locally", async () => {
    const { client, storage, seen } = await mkClient();
    await setRow(storage, mkMember("gm_1", "g_1", ["ebb/grant.*"]));

    const error = await client.actions
      .removeMember({ memberId: "gm_1" })
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(ActionRejectedError);
    expect((error as ActionRejectedError).rejections.map((rejection) => rejection.reason)).toEqual([
      "last_grant",
    ]);
    expect(actionCalls(seen)).toHaveLength(0);
  });

  it("membership.update refuses the group's last capable member from a pending local grant", async () => {
    const { client, storage, seen } = await mkClient();
    const hlc = makeHlc(1_711_036_800_010);
    await client.outbox.enqueue({
      id: "act_pending_grant",
      actor_id: "actor_1",
      hlc,
      gsn: 0,
      updates: [
        {
          id: "u_pending_grant_create",
          subject_id: "gm_1",
          model: EBB_MODEL_NAME,
          method: "create",
          hlc,
          data: null,
        },
        {
          id: "u_pending_grant",
          subject_id: "gm_1",
          component: "ebb/grant",
          method: "replace",
          data: {
            value: { group_id: "g_1", actor_id: "actor_1", permissions: ["ebb/grant.*"] },
            update_id: "u_pending_grant",
            hlc,
          },
        },
      ],
    });
    // The grant is only optimistically applied to the replica, never mirrored
    // into the committed store.
    expect(await storage.entities.get("gm_1")).toBeNull();

    const error = await client.actions
      .demoteMember({ memberId: "gm_1" })
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(ActionRejectedError);
    expect((error as ActionRejectedError).rejections.map((rejection) => rejection.reason)).toEqual([
      "last_grant",
    ]);
    expect(actionCalls(seen)).toHaveLength(0);
  });

  it("membership.delete refuses a last capable member whose grant row is only in the committed store", async () => {
    const { client, storage, seen } = await mkClient();
    await client.hydrateReplica();
    // An evicted/out-of-scope grant row is absent from the replica; the guard
    // must still see it through the committed-store fallback.
    await storage.entities.set(mkMember("gm_1", "g_1", ["ebb/grant.*"]));
    expect(client.replica.get("gm_1")).toBeUndefined();

    const error = await client.actions
      .removeMember({ memberId: "gm_1" })
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(ActionRejectedError);
    expect((error as ActionRejectedError).rejections.map((rejection) => rejection.reason)).toEqual([
      "last_grant",
    ]);
    expect(actionCalls(seen)).toHaveLength(0);
  });
});

describe("drafts — call order is wire order", () => {
  it("keeps a created entity's put ahead of its later patch", async () => {
    const { client, seen } = await mkClient();

    const created = await client.actions.createThenPatch();

    expect(actionCalls(seen)).toHaveLength(1);
    const updates = updatesOf(seen);
    const titleWrites = updates.filter(
      (update) => isComponentUpdate(update) && update.component === "todo/title",
    );
    expect(titleWrites).toHaveLength(2);
    expect(titleWrites[0]!.subject_id).toBe(created.id);
    expect((titleWrites[0]!.data as { value: unknown }).value).toBe("first");
    expect(titleWrites[1]!.subject_id).toBe(created.id);
    expect((titleWrites[1]!.data as { value: unknown }).value).toBe("second");

    // The create's membership row lands before the patch, not after the batch.
    const patchIndex = updates.indexOf(titleWrites[1]!);
    expect(
      updates
        .slice(0, patchIndex)
        .some((update) => isComponentUpdate(update) && update.component === "ebb/membership"),
    ).toBe(true);
  });

  it("keeps a created entity's put ahead of its later share", async () => {
    const { client, seen } = await mkClient();

    const created = await client.actions.createThenShare({ groupId: "g_2" });

    const updates = updatesOf(seen);
    expect(updates[0]).toMatchObject({ subject_id: created.id, method: "create", model: "todo" });
    expect(updates[1]).toMatchObject({ subject_id: created.id, component: "todo/title" });
    const memberships = rowsByModel(updates, "membership");
    expect(memberships.map((row) => rowFields(row)["group_id"])).toEqual(["g_1", "g_2"]);
    expect(memberships[1]![0]!.subject_id).toBe(membershipRowId(created.id, "g_2"));
  });

  it("skips a share of the group the batch's own create already filed", async () => {
    const { client, seen } = await mkClient();

    const created = await client.actions.createThenShare({ groupId: "g_1" });

    const updates = updatesOf(seen);
    expect(rowsByModel(updates, "membership")).toHaveLength(1);
    expect(
      updates.filter((update) => update.subject_id === created.id && update.method === "replace"),
    ).not.toHaveLength(0);
  });
});

describe("drafts — typed surface", () => {
  it("accepts wire fields and pointers, and refuses the inputs a type cannot carry", () => {
    const typecheck: () => void = () => {
      const drafts = null as unknown as ActionDrafts<typeof schema>;
      void drafts.todo.create(
        { title: "Ship", completed: false, tags: [], list: "list_1" },
        { groups: ["g_1"] },
      );
      // @ts-expect-error — `title` is a string on the wire.
      void drafts.todo.create({ title: 123, completed: false, tags: [] }, { groups: ["g_1"] });
      // @ts-expect-error — `completed` is a required wire field.
      void drafts.todo.create({ title: "Ship", tags: [] }, { groups: ["g_1"] });
      // @ts-expect-error — the draft `create` requires a `{ groups }` option.
      void drafts.todo.create({ title: "Ship", completed: false, tags: [] });
      void drafts.note.drop("note_1", ["draft"]);
      // @ts-expect-error — `body` is not a component of `note`.
      void drafts.note.drop("note_1", ["body"]);
      // @ts-expect-error — a system component is a torn edge or membership (#805/#803).
      void drafts.group.drop("g_1", ["name"]);
      // @ts-expect-error — an `membership` row scoping a group is meaningless.
      void drafts.group.addToGroup("g_1", "g_2");
      // @ts-expect-error — same for a `grant`.
      void drafts.membership.setGroups("gm_1", ["g_1"]);
    };
    expect(typecheck).toBeTypeOf("function");
  });
});
