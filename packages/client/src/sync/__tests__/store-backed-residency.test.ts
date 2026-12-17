/**
 * Residency at the client seam (#943).
 *
 * A row the replica holds carries a value for every component it knows, and a
 * row it does not hold is the entity store's to serve. A read claims what it
 * installs, so the value stays warm for one grace period and a remount inside
 * it reads nothing. Nothing is declared: a selection and a hold decide what a
 * read projects and what stays in memory.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  decodeSync,
  makeHlc,
  updateModel,
  type Action,
  type Entity,
  type FieldValue,
  type Update,
} from "@ebbjs/core";
import { createMemoryAdapter } from "@ebbjs/storage/memory";
import type { TSchema } from "@sinclair/typebox/type";

import {
  e,
  defineComponent,
  defineModel,
  makeRunId,
  ROOT_ANCHOR,
  TextCellSchema,
  type ModelDef,
  type TextCell,
} from "@ebbjs/schema";
import { defineRelationship, type RelationshipDef } from "@ebbjs/schema";
import { defineSchema, type Schema } from "@ebbjs/schema";
import { MissingComponentError } from "../../index";
import { createClient } from "../client";
import type { SyncClientOptions } from "../types";
import {
  callApplyAction,
  flushTasks,
  jsonResponse,
  linkAction,
  rowComponents,
  testActions,
  waitFor,
} from "../test-utils";

type AnyModelDef = ModelDef<Record<string, TSchema>>;
type AnyRelationshipDef = RelationshipDef<AnyModelDef, AnyModelDef>;
type AnySchema = Schema<
  Record<string, AnyModelDef>,
  Record<string, AnyRelationshipDef> | undefined
>;

/** A client mounted with the harness's actions, so `client.actions` is typed. */
type MountedClient<S extends AnySchema> = ReturnType<typeof harness<S>>["client"];

/** A promise the test settles by hand, so a gate is released rather than timed. */
const deferred = (): { readonly promise: Promise<void>; readonly resolve: () => void } => {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
};

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

function harness<S extends AnySchema>(
  activeSchema: S,
  opts: Omit<SyncClientOptions, "serverUrl" | "actorId" | "schema"> = {},
  storage = createMemoryAdapter(),
) {
  const written: Action[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith("/sync/actions")) {
      if (init?.body instanceof Uint8Array) {
        written.push(...decodeSync<{ actions: Action[] }>(init.body).actions);
      }
      return jsonResponse({ rejected: [] });
    }
    return jsonResponse({});
  }) as typeof fetch;
  const client = createClient({
    serverUrl: "http://x",
    actorId: "actor_1",
    storage,
    schema: activeSchema,
    actions: testActions(activeSchema),
    fetchImpl,
    ...opts,
  });
  return { client, storage, written };
}

const page = defineModel("page", { title: e.string() });
const pageBody = defineModel("page_body", { content: e.log(TextCellSchema) });
const pageSchema = defineSchema({
  models: { page, page_body: pageBody },
  relationships: {
    body: defineRelationship({
      source: page,
      target: pageBody,
      as: "body",
      sourceCardinality: "one",
    }),
  },
  version: 1,
});
const bodyDocModel = "page_body";
const bodyComponent = "page_body/content";

let seededDocument = 0;

/** The initial run an app passes to the document entity's `create`. */
const initialContent = (text: string): Record<string, TextCell> => {
  seededDocument += 1;
  const stamp = makeHlc(1_711_036_800_000 + seededDocument);
  const run: TextCell = {
    kind: "run",
    id: makeRunId(stamp, "actor_1"),
    text,
    author: "actor_1",
    stamp,
    anchor: ROOT_ANCHOR,
  };
  return { [run.id]: run };
};

/** The run text of a projected document row. */
const textOf = (content: Record<string, TextCell>): string =>
  Object.values(content)
    .flatMap((cell) => (cell.kind === "run" ? [cell.text] : []))
    .join("");

/**
 * Create a page with its document in one Action, optionally applying the echo
 * so the rows are durable.
 */
const createPage = async (
  client: MountedClient<typeof pageSchema>,
  written: readonly Action[],
  input: { title: string; body: string },
  gsn?: number,
): Promise<{ pageId: string; bodyId: string }> => {
  const before = written.length;
  const { pageId } = await client.actions.run(({ page: pageDraft, page_body }) => {
    const createdPage = pageDraft.create({ title: input.title }, { groups: ["g_1"] });
    const createdBody = page_body.create(
      { content: initialContent(input.body) },
      { groups: ["g_1"] },
    );
    pageDraft.link(createdPage.id, "body", createdBody.id);
    return { pageId: createdPage.id };
  });
  const created = written.slice(before);
  if (gsn !== undefined) {
    for (const action of created) await callApplyAction(client, { ...action, gsn });
  }
  const bodyId = created[0]!.updates.find(
    (update) => updateModel(update) === bodyDocModel,
  )!.subject_id;
  return { pageId, bodyId };
};

const field = (value: unknown, id: string): FieldValue => ({
  value,
  update_id: id,
  hlc: makeHlc(1),
});

const seedAction = (gsn: number, updates: Update[]): Action => ({
  id: `a_${gsn}`,
  actor_id: "actor_1",
  hlc: makeHlc(10 + gsn),
  gsn,
  updates,
});

/** A link merge on its source row: one presence key at `(as, type)`. */
const link = (gsn: number, sourceId: string, as: string, type: string, targetId: string): Action =>
  linkAction({
    id: `a_${gsn}`,
    hlc: makeHlc(10 + gsn),
    gsn,
    sourceId,
    edges: [{ as, type, targetId }],
  });

const put = (gsn: number, id: string, type: string, fields: Record<string, unknown>): Action =>
  seedAction(
    gsn,
    rowComponents(type, fields).map(
      ([component, value]): Update => ({
        id: `u_${gsn}_${component}`,
        subject_id: id,
        component,
        method: "replace" as const,
        data: field(value, `u_${gsn}_${component}`),
      }),
    ),
  );

// ---------------------------------------------------------------------------
// Residency
// ---------------------------------------------------------------------------

describe("a synced row is resident", () => {
  it("keeps every component a synced row carries, with no declaration to consult", async () => {
    const { client, written } = harness(pageSchema);
    const { pageId, bodyId } = await createPage(
      client,
      written,
      { title: "One", body: "hello" },
      1,
    );

    // The link and the two memberships are platform rows, so they share the
    // `ebb` model and the component is what distinguishes them. The page's
    // edge is a key of the page row itself, so it adds no row.
    expect(client.replicaStats.byModel).toMatchObject({ page: 1, page_body: 1, ebb: 2 });
    expect(client.replica.get(pageId)?.data.fields.title.value).toBe("One");
    expect(client.replica.components("ebb/membership")).toHaveLength(2);
    expect(client.replica.components("ebb/link")).toEqual([pageId]);

    const created = client.replica.get(bodyId);
    expect(created?.exists).toBe(true);
    expect(created?.model).toBe(bodyDocModel);
    expect(client.replica.isComponentResident(bodyId, bodyComponent)).toBe(true);
    // A map-shaped body applied by the log enters grace directly when no hold
    // exists; it stays resident until that grace period ends.
    expect(client.replicaStats.residency).toMatchObject({
      held: 0,
      inGrace: 1,
      resident: 1,
      timers: 1,
      byComponent: { "page_body/content": { held: 0, inGrace: 1 } },
    });

    const body = await client.page_body.get(bodyId);
    expect(textOf(body!.content ?? {})).toBe("hello");

    const parent = await client.page.get(pageId);
    expect((await parent!.body)!.id).toBe(bodyId);
  });

  it("leaves a row it installed for a read warm for the grace period", async () => {
    const { client, written } = harness(pageSchema, { residencyTtlMs: 0 });
    const { bodyId } = await createPage(client, written, { title: "One", body: "hello" }, 1);
    // A row outside the client's subscribed set: the store keeps it, the
    // replica does not hold it.
    client.replica.evict([bodyId]);
    expect(client.replica.get(bodyId)).toBeUndefined();

    await client.replica.read(bodyId, [bodyComponent]);
    const body = await client.page_body.get(bodyId);

    expect(textOf(body!.content ?? {})).toBe("hello");
    expect(client.replica.get(bodyId)).toBeDefined();
    // The read released its hold before projecting, so the map value stays
    // resident on the grace period alone.
    expect(client.replicaStats.residency).toMatchObject({
      held: 0,
      inGrace: 1,
      resident: 1,
      byComponent: { "page_body/content": { held: 0, inGrace: 1 } },
    });
  });

  it("releases a read value once its grace period elapses, journaling nothing", async () => {
    const { client, written } = harness(pageSchema, { residencyTtlMs: 10 });
    const { bodyId } = await createPage(client, written, { title: "One", body: "hello" }, 1);
    client.replica.evict([bodyId]);

    await client.replica.read(bodyId, [bodyComponent]);
    await client.page_body.get(bodyId);
    expect(client.replica.isComponentResident(bodyId, bodyComponent)).toBe(true);
    const revision = client.replica.revision;

    await waitFor(() => !client.replica.isComponentResident(bodyId, bodyComponent));

    // The map-shaped body left the value cache, but the row and the component
    // it carries stay in the index. Expiry journals nothing.
    expect(client.replica.get(bodyId)).toBeDefined();
    expect(client.replica.components(bodyComponent)).toEqual([bodyId]);
    expect(client.replica.revision).toBe(revision);
    expect(client.replica.changesSince(revision)).toEqual([]);
    expect(client.replicaStats.residency).toMatchObject({ held: 0, inGrace: 0, resident: 0 });
  });

  it("rebuilds the row a read installed on a cold start, without reading its body", async () => {
    const { client, storage, written } = harness(pageSchema);
    const { bodyId } = await createPage(client, written, { title: "One", body: "hello" }, 1);
    client.replica.evict([bodyId]);
    await client.replica.read(bodyId, [bodyComponent]);
    expect(client.replica.isComponentResident(bodyId, bodyComponent)).toBe(true);
    const rowsBefore = client.replicaStats.entities;

    // A cold start rebuilds the row list from the store; the map-shaped body is
    // named on the entry and its value is never read.
    const reloaded = harness(pageSchema, {}, storage);
    await reloaded.client.hydrateReplica();
    const types = reloaded.client.replica.iterate(bodyDocModel).map((row) => row.model);
    expect(types).toContain(bodyDocModel);
    expect(reloaded.client.replica.iterate("page")).toHaveLength(1);
    expect(reloaded.client.replica.components("ebb/membership")).toHaveLength(2);
    expect(reloaded.client.replicaLoad?.rowsRebuilt).toBe(rowsBefore);
    expect(reloaded.client.replica.carriedComponents(bodyId)).toContain(bodyComponent);
    expect(reloaded.client.replica.isComponentResident(bodyId, bodyComponent)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Store-backed reads with no declaration (#943)
// ---------------------------------------------------------------------------

describe("store-backed reads with no declaration", () => {
  const note = defineModel("note", { title: e.string(), body: e.string() });
  const storeSchema = defineSchema({ models: { note }, version: 1 });
  const storedId = "note_1";

  it("serves a component the replica does not hold from the entity store and makes it resident", async () => {
    const { client, storage } = harness(storeSchema, { residencyTtlMs: 0 });
    await callApplyAction(client, put(1, storedId, "note", { title: "One", body: "300 KB body" }));
    client.replica.evict([storedId]);
    expect(client.replica.get(storedId)).toBeUndefined();
    expect(await client.note.get(storedId)).toBeNull();

    const served = vi.spyOn(storage.entities, "get");
    const readComponent = vi.spyOn(storage.entities, "readComponent");
    const loaded = await client.replica.read(storedId, ["note/title", "note/body"]);

    expect(loaded?.data.fields.title?.value).toBe("One");
    expect(loaded?.data.fields.body?.value).toBe("300 KB body");
    // The store was the row's source, read one component at a time: the values
    // it served are the replica's now, and no whole row was materialized.
    expect(served).not.toHaveBeenCalled();
    expect(readComponent).toHaveBeenCalledWith(storedId, "note/title");
    expect(readComponent).toHaveBeenCalledWith(storedId, "note/body");
    expect(client.replica.isComponentResident(storedId, "note/title")).toBe(true);
    expect(client.replica.isComponentResident(storedId, "note/body")).toBe(true);
    expect(await client.note.get(storedId)).toMatchObject({
      id: storedId,
      title: "One",
      body: "300 KB body",
    });
    served.mockRestore();
    readComponent.mockRestore();
  });

  it("makes a selected component resident with no static declaration", async () => {
    const { client } = harness(storeSchema, { residencyTtlMs: 0 });
    await callApplyAction(client, put(1, storedId, "note", { title: "One", body: "300 KB body" }));

    const row = await client.note.get(storedId, { select: { body: true } });

    expect(row).toMatchObject({ id: storedId, body: "300 KB body" });
    expect(row).not.toHaveProperty("title");
    expect(client.replica.isComponentResident(storedId, "note/body")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Per-component store reads (#980)
// ---------------------------------------------------------------------------

describe("per-component store reads (#980)", () => {
  const note = defineModel("note", { title: e.string(), body: e.string() });
  const noteSchema = defineSchema({ models: { note }, version: 1 });
  const storedId = "note_1";

  it("a replica cold read reads one component through the store without a whole-row read", async () => {
    const { client, storage } = harness(noteSchema, { residencyTtlMs: 10 });
    await callApplyAction(client, put(1, storedId, "note", { title: "One", body: "300 KB body" }));
    client.replica.evict([storedId]);

    const wholeRow = vi.spyOn(storage.entities, "get");
    const readComponent = vi.spyOn(storage.entities, "readComponent");
    const loaded = await client.replica.read(storedId, ["note/body"]);

    expect(loaded?.data.fields.body).toBeDefined();
    expect(wholeRow).not.toHaveBeenCalled();
    expect(readComponent).toHaveBeenCalledWith(storedId, "note/body");
    expect(readComponent).not.toHaveBeenCalledWith(storedId, "note/title");
    // The store's carried set came back with the read, so installing body
    // leaves title carried but not resident instead of shrinking the set.
    expect([...client.replica.carriedComponents(storedId)].sort()).toEqual([
      "note/body",
      "note/title",
    ]);
    expect(client.replica.isComponentResident(storedId, "note/title")).toBe(false);
    wholeRow.mockRestore();
    readComponent.mockRestore();
  });

  it("namespace.getRow projects a replica row without a whole-row store read", async () => {
    const { client, storage } = harness(noteSchema);
    await callApplyAction(client, put(1, storedId, "note", { title: "One", body: "300 KB body" }));
    const wholeRow = vi.spyOn(storage.entities, "get");

    const row = await client.note.get(storedId);

    expect(row).toMatchObject({ id: storedId, title: "One", body: "300 KB body" });
    expect(wholeRow).not.toHaveBeenCalled();
    wholeRow.mockRestore();
  });

  it("writes the action's components durably before the replica publishes the revision", async () => {
    const { client, storage } = harness(noteSchema);
    const write = vi.spyOn(storage.entities, "writeComponents");
    const ingest = vi.spyOn(client.replica, "ingest");

    await callApplyAction(client, put(1, storedId, "note", { title: "One", body: "300 KB body" }));

    expect(write).toHaveBeenCalled();
    expect(ingest).toHaveBeenCalled();
    // `ingest` is what advances the revision and notifies readers, so the
    // durable component write must have completed before it (#970).
    expect(write.mock.invocationCallOrder[0]).toBeLessThan(ingest.mock.invocationCallOrder[0]);
    expect(client.replica.revision).toBeGreaterThan(0);
    write.mockRestore();
    ingest.mockRestore();
  });

  it("repairs a log-ahead-of-store gap when a writer hydrates", async () => {
    const storage = createMemoryAdapter();
    const first = harness(noteSchema, {}, storage);
    await callApplyAction(
      first.client,
      put(1, storedId, "note", { title: "One", body: "300 KB body" }),
    );
    // A crash between the log append and the component write leaves the row
    // store behind the log.
    await storage.entities.reset();
    expect(await storage.entities.readComponent(storedId, "note/body")).toBeUndefined();

    const second = harness(noteSchema, {}, storage);
    await second.client.hydrateReplica();

    expect(await storage.entities.readComponent(storedId, "note/body")).toBeDefined();
    expect(await storage.entities.rowMeta(storedId)).toMatchObject({ model: "note" });
    expect(await storage.entities.appliedPosition()).toBe(1);
  });

  it("holds a queued append out of a writer's hydration", async () => {
    const storage = createMemoryAdapter();
    const first = harness(noteSchema, {}, storage);
    await callApplyAction(
      first.client,
      put(1, storedId, "note", { title: "One", body: "300 KB body" }),
    );

    const second = harness(noteSchema, {}, storage);
    const started = deferred();
    const gate = deferred();
    const rebuildThrough = storage.entities.rebuildRows.bind(storage.entities);
    const rebuild = vi
      .spyOn(storage.entities, "rebuildRows")
      .mockImplementationOnce(async (options) => {
        started.resolve();
        await gate.promise;
        return rebuildThrough(options);
      });
    const write = vi.spyOn(storage.entities, "writeComponents");

    const hydrating = second.client.hydrateReplica();
    await started.promise;
    // `first` is already hydrated, so its append reaches the adapter directly
    // and queues behind `second`'s base observation.
    const appended = callApplyAction(
      first.client,
      put(2, "note_2", "note", { title: "Two", body: "Second body" }),
    );
    await flushTasks();
    // The append has not interleaved with the base observation.
    expect(write).not.toHaveBeenCalled();

    gate.resolve();
    await hydrating;
    await appended;

    expect(rebuild).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(1);
    // The base was observed before the append, so the hydration ends at the
    // position it read; the appending replica ingests the append at its own
    // position once the queue lets it land.
    expect(second.client.replicaStats.position).toBe(1);
    expect(first.client.replica.get("note_2")?.data.fields.title.value).toBe("Two");
    expect(first.client.replicaStats.position).toBe(2);
    expect(await storage.entities.appliedPosition()).toBe(2);
    rebuild.mockRestore();
    write.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// Residency per row (#943)
// ---------------------------------------------------------------------------

describe("residency per row", () => {
  const note = defineModel("note", {
    title: e.string(),
    status: e.string(),
    updated_at: e.number(),
    body: defineComponent("note/body", e.string()),
  });
  const noteSchema = defineSchema({ models: { note }, version: 1 });
  const noteId = "note_1";

  const seedNote = (client: ReturnType<typeof harness<typeof noteSchema>>["client"]) =>
    callApplyAction(
      client,
      put(1, noteId, "note", {
        title: "One",
        status: "open",
        updated_at: 7,
        body: "300 KB body",
      }),
    );

  it("keeps every component of a row the log applied", async () => {
    const { client } = harness(noteSchema, { residencyTtlMs: 0 });
    await seedNote(client);

    expect(Object.keys(client.replica.get(noteId)?.data.fields ?? {}).sort()).toEqual([
      "body",
      "status",
      "title",
      "updated_at",
    ]);
    expect(client.replicaStats).toMatchObject({ components: 4, residency: { resident: 0 } });

    const row = await client.note.get(noteId);
    expect(row?.body).toBe("300 KB body");
    expect(client.replicaStats.residency.resident).toBe(0);
  });

  it("keeps a row a read installed instead of losing it", async () => {
    const { client } = harness(noteSchema, { residencyTtlMs: 10 });
    await seedNote(client);
    client.replica.evict([noteId]);

    await client.replica.read(noteId, [
      "note/title",
      "note/status",
      "note/updated_at",
      "note/body",
    ]);
    expect(await client.note.get(noteId)).toMatchObject({ body: "300 KB body" });
    await waitFor(() => client.replicaStats.residency.resident === 0);

    // A leaf value is always resident in the row index, so the row survives
    // the grace period and the next read projects it without a store round
    // trip that would have to rebuild its existence.
    expect(client.replica.get(noteId)).toBeDefined();
    expect(await client.note.get(noteId)).toMatchObject({ body: "300 KB body" });
    expect(client.replica.components("note/body")).toEqual([noteId]);
  });

  it("keeps the committed value in the local store after an applied write", async () => {
    const { client, storage } = harness(noteSchema);
    await seedNote(client);

    const stored = await storage.entities.get(noteId);
    expect(stored?.data.fields.body).toEqual(expect.objectContaining({ value: "300 KB body" }));

    await client.note.get(noteId);
    const reopened = await client.note.get(noteId);
    expect(reopened?.body).toBe("300 KB body");
  });
});

// ---------------------------------------------------------------------------
// Local view over the committed store (#981)
// ---------------------------------------------------------------------------

describe("local view over the committed store", () => {
  const note = defineModel("note", { title: e.string(), body: e.string() });
  const noteSchema = defineSchema({ models: { note }, version: 1 });
  const noteId = "note_1";

  const mapNote = defineModel("note", {
    title: e.string(),
    body: defineComponent("note/body", e.map(e.string())),
  });
  const mapNoteSchema = defineSchema({ models: { note: mapNote }, version: 1 });

  const mapNoteRow = (): Entity => ({
    id: noteId,
    model: "note",
    data: {
      fields: {
        title: field("One", "u_title"),
        body: { map: { block_0: field("300 KB body", "u_body_block") } },
      },
    },
    exists: true,
    created_hlc: makeHlc(10),
    updated_hlc: makeHlc(10),
    deleted_hlc: null,
    last_gsn: 1,
  });

  it("keeps a nonresident removable component on the committed row while a local update shows in the local view", async () => {
    const storage = createMemoryAdapter();
    // `note/body` is a map-shaped component, so ADR 0007 makes its value
    // removable: the cold start names it on the entry and reads only the leaf.
    await storage.entities.set(mapNoteRow());

    const { client } = harness(mapNoteSchema, {}, storage);
    await client.hydrateReplica();
    expect(client.replicaLoad?.rowsRebuilt).toBe(1);
    expect(client.replicaLoad?.leafComponentsRead).toBe(1);
    expect(client.replica.isComponentResident(noteId, "note/body")).toBe(false);

    await client.actions.run(({ note: notes }) => notes.update(noteId, { title: "Two" }));

    // The local view composes the optimistic leaf over the materialized base
    // row; the committed store keeps its row until the echo.
    const local = await client.readLocalEntity(noteId);
    expect(local?.data.fields.title).toEqual(expect.objectContaining({ value: "Two" }));
    expect(local?.data.fields.body).toEqual({
      map: { block_0: expect.objectContaining({ value: "300 KB body" }) },
    });
    const stored = await storage.entities.get(noteId);
    expect(stored?.data.fields.title).toEqual(expect.objectContaining({ value: "One" }));
    expect(stored?.data.fields.body).toEqual({
      map: { block_0: expect.objectContaining({ value: "300 KB body" }) },
    });
  });

  it("composes an optimistic merge over a nonresident removable map without writing the store", async () => {
    const storage = createMemoryAdapter();
    await storage.entities.set(mapNoteRow());

    const { client } = harness(mapNoteSchema, {}, storage);
    await client.hydrateReplica();
    expect(client.replica.isComponentResident(noteId, "note/body")).toBe(false);

    await client.outbox.enqueue({
      id: "act_local_body",
      actor_id: "actor_1",
      hlc: makeHlc(20),
      gsn: 0,
      updates: [
        {
          id: "u_local_body",
          subject_id: noteId,
          component: "note/body",
          method: "merge",
          data: { map: { block_1: field("local", "u_local_block_1") } },
        },
      ],
    });

    const local = await client.readLocalEntity(noteId);
    expect(local?.data.fields.body).toEqual({
      map: {
        block_0: expect.objectContaining({ value: "300 KB body" }),
        block_1: expect.objectContaining({ value: "local" }),
      },
    });
    // The optimistic key lives only in the replica; the committed component
    // still holds the base keys alone.
    const stored = await storage.entities.readComponent(noteId, "note/body");
    expect(stored).toEqual({
      map: { block_0: expect.objectContaining({ value: "300 KB body" }) },
    });
  });

  it("leaves the committed row untouched when an optimistic patch applies over an applied row", async () => {
    const { client, storage } = harness(noteSchema);
    await callApplyAction(client, put(1, noteId, "note", { title: "One", body: "300 KB body" }));

    await client.actions.run(({ note: notes }) => notes.update(noteId, { title: "Two" }));

    expect((await client.readLocalEntity(noteId))?.data.fields.title).toEqual(
      expect.objectContaining({ value: "Two" }),
    );
    const stored = await storage.entities.get(noteId);
    expect(stored?.data.fields.title).toEqual(expect.objectContaining({ value: "One" }));
    expect(stored?.data.fields.body).toEqual(expect.objectContaining({ value: "300 KB body" }));
  });
});

// ---------------------------------------------------------------------------
// Every component of a row (#934)
// ---------------------------------------------------------------------------

describe("a row with more components than the old window", () => {
  // Twenty components on one row, past the 16 the removed window held: on that
  // code the earliest reads were dropped from the returned row.
  const fields = Array.from({ length: 20 }, (_, index) => `f_${index}`);
  const values = Object.fromEntries(fields.map((field) => [field, `${field} value`]));
  const wideNote = defineModel(
    "wide_note",
    Object.fromEntries(
      fields.map((field) => [field, defineComponent(`wide_note/${field}`, e.string())]),
    ),
  );
  const wideNoteSchema = defineSchema({ models: { wide_note: wideNote }, version: 1 });
  const wideNoteId = "wide_note_1";

  it("returns every component the read projects", async () => {
    const { client } = harness(wideNoteSchema, { residencyTtlMs: 0 });
    await callApplyAction(client, put(1, wideNoteId, "wide_note", values));

    const row = await client.wide_note.get(wideNoteId);

    expect(row).toMatchObject({ id: wideNoteId, ...values });
    expect(
      fields.filter(
        (field) => !client.replica.isComponentResident(wideNoteId, `wide_note/${field}`),
      ),
    ).toEqual([]);
    // No cap trimmed the earliest reads, and nothing had to be held: the row
    // arrived whole.
    expect(client.replicaStats.residency.resident).toBe(0);
  });

  it("returns every component of a row it reads back from the store", async () => {
    const { client } = harness(wideNoteSchema, { residencyTtlMs: 0 });
    await callApplyAction(client, put(1, wideNoteId, "wide_note", values));
    client.replica.evict([wideNoteId]);

    await client.replica.read(
      wideNoteId,
      fields.map((field) => `wide_note/${field}`),
    );
    const row = await client.wide_note.get(wideNoteId);

    expect(row).toMatchObject({ id: wideNoteId, ...values });
    expect(
      fields.filter(
        (field) => !client.replica.isComponentResident(wideNoteId, `wide_note/${field}`),
      ),
    ).toEqual([]);
    // Every component is a leaf, so each stays in its row entry with no
    // residency key or grace period.
    expect(client.replicaStats.residency).toMatchObject({
      held: 0,
      inGrace: 0,
      resident: 0,
    });
  });
});

describe("a row with three components", () => {
  const threeNote = defineModel("three_note", {
    title: defineComponent("three_note/title", e.string()),
    body: defineComponent("three_note/body", e.string()),
    appendix: defineComponent("three_note/appendix", e.string()),
  });
  const threeNoteSchema = defineSchema({ models: { three_note: threeNote }, version: 1 });
  const threeNoteId = "three_note_1";

  it("returns all three after all three are read", async () => {
    const { client } = harness(threeNoteSchema, { residencyTtlMs: 0 });
    await callApplyAction(
      client,
      put(1, threeNoteId, "three_note", {
        title: "One",
        body: "300 KB body",
        appendix: "1 MB appendix",
      }),
    );
    client.replica.evict([threeNoteId]);

    await client.replica.read(threeNoteId, [
      "three_note/title",
      "three_note/body",
      "three_note/appendix",
    ]);
    const row = await client.three_note.get(threeNoteId);

    expect(row).toMatchObject({
      id: threeNoteId,
      title: "One",
      body: "300 KB body",
      appendix: "1 MB appendix",
    });
    expect(
      ["title", "body", "appendix"].map((field) =>
        client.replica.isComponentResident(threeNoteId, `three_note/${field}`),
      ),
    ).toEqual([true, true, true]);
    expect(client.replicaStats.residency).toMatchObject({
      held: 0,
      inGrace: 0,
      resident: 0,
    });
  });
});

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

describe("querying resident types", () => {
  it("keeps a query over resident rows synchronous", async () => {
    const { client, written } = harness(pageSchema);
    await createPage(client, written, { title: "One", body: "hello" }, 1);

    const store = client.page.query().result();
    const unsubscribe = store.subscribe(() => {});
    await flushTasks();

    expect(store.getSnapshot().status).toBe("current");
    expect(store.getSnapshot().data?.map((row) => row.title)).toEqual(["One"]);
    unsubscribe();
  });
});

// ---------------------------------------------------------------------------
// A source row joining a row the replica does not hold
// ---------------------------------------------------------------------------

describe("a source joining a row the replica does not hold", () => {
  const pageEntity = defineModel("page", { title: e.string() });
  const contentEntity = defineModel("page_content", { text: e.string() });
  const joinSchema = defineSchema({
    models: { page: pageEntity, page_content: contentEntity },
    relationships: {
      page_content: defineRelationship({
        source: pageEntity,
        target: contentEntity,
        as: "content",
        sourceCardinality: "one",
      }),
    },
    version: 1,
  });

  const seed = async (client: MountedClient<typeof joinSchema>) => {
    await callApplyAction(client, put(1, "page_content_1", "page_content", { text: "body" }));
    await callApplyAction(client, put(2, "page_1", "page", { title: "One" }));
    await callApplyAction(client, link(3, "page_1", "content", "page", "page_content_1"));
    // The joined row is the store's to serve for this read.
    client.replica.evict(["page_content_1"]);
  };

  it("reads the joined row before projecting, without journaling the read", async () => {
    const { client } = harness(joinSchema, { residencyTtlMs: 0 });
    await seed(client);

    const store = client.page.query().with({ content: true }).result();
    const unsubscribe = store.subscribe(() => {});
    await waitFor(() => store.getSnapshot().status === "current");

    const joined = (): { id: string; text: string } | null | undefined =>
      store.getSnapshot().data?.[0]?.content as { id: string; text: string } | null | undefined;
    expect(joined()).toMatchObject({ id: "page_content_1", text: "body" });
    expect(client.replica.isComponentResident("page_content_1", "page_content/text")).toBe(true);

    // The joined body was installed by a read: residency, not content, so the
    // retained result has no reason to re-run.
    const revision = client.replica.revision;
    await flushTasks();
    expect(store.getSnapshot().status).toBe("current");
    expect(joined()).toMatchObject({ id: "page_content_1", text: "body" });
    expect(client.replica.revision).toBe(revision);
    expect(client.replica.changesSince(revision)).toEqual([]);

    unsubscribe();
  });
});

// ---------------------------------------------------------------------------
// A short read fails loudly (#974)
// ---------------------------------------------------------------------------

describe("a read that cannot supply a carried component fails loudly (#974)", () => {
  const note = defineModel("note", {
    title: e.string(),
    body: defineComponent("note/body", e.map(e.string())),
  });
  const noteSchema = defineSchema({ models: { note }, version: 1 });
  const bodyComponentName = "note/body";

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** One monotonic gsn for every applied action, so the action log never rewinds. */
  let gsn = 0;

  /**
   * A row the replica carries whose removable body left memory after grace and
   * that the store cannot supply. The store's index still names the component
   * as carried, so the row exists and the read is short.
   */
  const withUnsuppliedBody = async () => {
    const { client, storage, written } = harness(noteSchema, { residencyTtlMs: 10 });
    gsn += 1;
    const before = written.length;
    await client.actions.run(({ note: notes }) => {
      notes.create({ title: "One", body: { text: "hello" } }, { groups: ["g_1"] });
    });
    const created = written.slice(before);
    for (const action of created) await callApplyAction(client, { ...action, gsn });
    const noteId = created[0]!.updates.find((update) => updateModel(update) === "note")!.subject_id;

    await waitFor(() => !client.replica.isComponentResident(noteId, bodyComponentName));
    expect(client.replica.get(noteId)).toBeDefined();

    const stored = storage.entities.readComponent.bind(storage.entities);
    vi.spyOn(storage.entities, "readComponent").mockImplementation(async (id, component) =>
      id === noteId && component === bodyComponentName ? undefined : stored(id, component),
    );
    return { client, noteId, storage };
  };

  // `SelectedEntityRow` over a map-shaped field exceeds TS's instantiation
  // depth; these reads are runtime assertions.
  const getSelected = (
    client: ReturnType<typeof harness<typeof noteSchema>>["client"],
    id: string,
    select: Record<string, true>,
  ): Promise<Record<string, unknown> | null> =>
    (
      client.note.get as unknown as (
        id: string,
        options: unknown,
      ) => Promise<Record<string, unknown> | null>
    )(id, { select });

  it("whole-row get rejects naming the id and the missing components", async () => {
    const { client, noteId } = await withUnsuppliedBody();

    const failure = await client.note.get(noteId).catch((thrown: unknown) => thrown);

    expect(failure).toBeInstanceOf(MissingComponentError);
    expect(failure).toMatchObject({
      name: "MissingComponentError",
      entityId: noteId,
      components: [bodyComponentName],
    });
  });

  it("a selection of the missing component rejects instead of omitting it", async () => {
    const { client, noteId } = await withUnsuppliedBody();

    const failure = await getSelected(client, noteId, { body: true }).catch(
      (thrown: unknown) => thrown,
    );

    expect(failure).toBeInstanceOf(MissingComponentError);
    expect(failure).toMatchObject({ entityId: noteId, components: [bodyComponentName] });
  });

  it("a row the replica does not hold reads as absent even for a selection", async () => {
    const { client, noteId } = await withUnsuppliedBody();
    client.replica.evict([noteId]);

    expect(await getSelected(client, noteId, { title: true })).toBeNull();
  });

  it("a resident row still answers a selection that avoids the missing component", async () => {
    const { client, noteId } = await withUnsuppliedBody();
    expect(client.replica.get(noteId)).toBeDefined();

    const row = await getSelected(client, noteId, { title: true });

    expect(row).toMatchObject({ id: noteId, title: "One" });
  });

  it("a query projection rejects instead of projecting a partial row", async () => {
    const { client, noteId } = await withUnsuppliedBody();

    let failure: unknown;
    try {
      await client.note.query();
    } catch (thrown) {
      failure = thrown;
    }

    expect(failure).toBeInstanceOf(MissingComponentError);
    expect(failure).toMatchObject({ entityId: noteId, components: [bodyComponentName] });
  });

  it("a retained result reports the failure rather than serving a short row", async () => {
    const { client } = await withUnsuppliedBody();

    const store = client.note.query().result();
    const detach = store.subscribe(() => {});
    await waitFor(() => store.getSnapshot().status === "failed");

    expect(store.getSnapshot().error).toBeInstanceOf(MissingComponentError);
    expect(store.getSnapshot().data).toBeUndefined();
    detach();
  });

  it("a row the replica does not hold reads as absent instead of falling back to the store", async () => {
    const { client, noteId } = await withUnsuppliedBody();
    client.replica.evict([noteId]);
    expect(client.replica.get(noteId)).toBeUndefined();

    expect(await client.note.get(noteId)).toBeNull();
    expect(client.replica.get(noteId)).toBeUndefined();
  });

  it("a row the replica cannot rebuild still reads as absent", async () => {
    const { client, noteId, storage } = await withUnsuppliedBody();
    client.replica.evict([noteId]);
    vi.mocked(storage.entities.readComponent).mockImplementation(async () => undefined);

    expect(await client.note.get(noteId)).toBeNull();
    expect(client.replica.get(noteId)).toBeUndefined();
  });

  it("the pre-sync capture keeps the rows it could read when one row's component cannot load", async () => {
    const { client, storage, written } = harness(noteSchema, { residencyTtlMs: 10 });
    const createNote = async (title: string): Promise<string> => {
      gsn += 1;
      const before = written.length;
      await client.actions.run(({ note: notes }) => {
        notes.create({ title, body: { text: "hello" } }, { groups: ["g_1"] });
      });
      const created = written.slice(before);
      for (const action of created) await callApplyAction(client, { ...action, gsn });
      return created[0]!.updates.find((update) => updateModel(update) === "note")!.subject_id;
    };
    const readableId = await createNote("Readable");
    const unreadableId = await createNote("Unreadable");
    await waitFor(
      () =>
        !client.replica.isComponentResident(readableId, bodyComponentName) &&
        !client.replica.isComponentResident(unreadableId, bodyComponentName),
    );
    const stored = storage.entities.readComponent.bind(storage.entities);
    vi.spyOn(storage.entities, "readComponent").mockImplementation(async (id, component) =>
      id === unreadableId && component === bodyComponentName ? undefined : stored(id, component),
    );
    // The unreadable row is at risk first, so a capture that aborts the pass
    // would never reach the readable one.
    const pending = (actionId: string, entityId: string, hlc: string): Action => ({
      id: actionId,
      actor_id: "actor_1",
      hlc,
      gsn: 0,
      updates: [
        {
          id: `${actionId}_u`,
          subject_id: entityId,
          component: "note/title",
          method: "replace",
          data: { value: "Pending", update_id: `${actionId}_u`, hlc },
        },
      ],
    });
    await client.outbox.enqueue(
      pending("act_unreadable", unreadableId, makeHlc(1_711_036_801_000)),
    );
    await client.outbox.enqueue(pending("act_readable", readableId, makeHlc(1_711_036_801_001)));
    // The premise: that row's read really does fail, so the pass has to survive it.
    await expect(client.readLocalEntity(unreadableId)).rejects.toBeInstanceOf(
      MissingComponentError,
    );

    await (
      client as unknown as { capturePreSyncSnapshots(id: string): Promise<void> }
    ).capturePreSyncSnapshots("cu_1");

    const captured = (
      client as unknown as { preSyncCaptures: Map<string, Map<string, Entity>> }
    ).preSyncCaptures.get("cu_1");
    expect(captured?.has(readableId)).toBe(true);
    expect(captured?.has(unreadableId)).toBe(false);
  });

  it("the pre-sync capture materializes a nonresident removable component into before", async () => {
    const { client, written } = harness(noteSchema, { residencyTtlMs: 10 });
    gsn += 1;
    const before = written.length;
    await client.actions.run(({ note: notes }) => {
      notes.create({ title: "One", body: { text: "hello" } }, { groups: ["g_1"] });
    });
    const created = written.slice(before);
    for (const action of created) await callApplyAction(client, { ...action, gsn });
    const noteId = created[0]!.updates.find((update) => updateModel(update) === "note")!.subject_id;
    await waitFor(() => !client.replica.isComponentResident(noteId, bodyComponentName));

    const hlc = makeHlc(2_000_000_000_000);
    await client.outbox.enqueue({
      id: "act_pending_title",
      actor_id: "actor_1",
      hlc,
      gsn: 0,
      updates: [
        {
          id: "u_pending_title",
          subject_id: noteId,
          component: "note/title",
          method: "replace",
          data: { value: "Pending", update_id: "u_pending_title", hlc },
        },
      ],
    });
    expect(client.replica.isComponentResident(noteId, bodyComponentName)).toBe(false);

    await (
      client as unknown as { capturePreSyncSnapshots(id: string): Promise<void> }
    ).capturePreSyncSnapshots("cu_1");

    const captured = (
      client as unknown as { preSyncCaptures: Map<string, Map<string, Entity>> }
    ).preSyncCaptures
      .get("cu_1")
      ?.get(noteId);
    // `before` is the local view: the pending title rides in the overlay, and
    // the nonresident body is materialized through the store seam rather than
    // skipped.
    expect(captured?.data.fields.title).toEqual(expect.objectContaining({ value: "Pending" }));
    expect(captured?.data.fields.body).toEqual({
      map: { text: expect.objectContaining({ value: "hello" }) },
    });
  });
});
