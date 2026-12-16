/**
 * Tests for `QueryBuilder.subscribe` — the change listener for a chain that
 * lowers to the engine-retained result.
 *
 * `builder.subscribe(listener)` fires on a change event the results view
 * evaluated, and only when that event leaves the retained result different: a
 * change to the source or a joined model that preserves the result stays
 * silent, and the listener never fires on subscribe itself — the first run
 * only primes the store. Membership is not filtered here;
 * `EntityNamespace.subscribe` is the membership-filtered surface. A chain over
 * already-materialized rows has no engine binding for a change event, so it
 * refuses `subscribe()` and must be awaited to re-read.
 */

import { describe, it, expect } from "vitest";
import { makeHlc, type Action, type Entity } from "@ebbjs/core";
import { defineModel, e } from "@ebbjs/schema";
import { defineSchema } from "@ebbjs/schema";
import { createClient } from "../client";
import { buildQueryBuilder } from "../query-builder";
import { createMemoryAdapter } from "@ebbjs/storage/memory";
import { callApplyAction } from "../test-utils";

const todo = defineModel("todo", {
  title: e.string(),
  completed: e.boolean(),
});

const note = defineModel("note", {
  body: e.string(),
});

const schema = defineSchema({
  models: { todo, note },
  version: 1,
});

const mkTodoAction = (gsn: number, subjectId: string): Action => ({
  id: `act_${gsn}`,
  actor_id: "actor_1",
  hlc: makeHlc(1_711_036_800_000, gsn),
  gsn,
  updates: [
    {
      id: `${`u_${gsn}`}_0`,
      subject_id: subjectId,
      component: "todo/title",
      method: "replace",
      data: { value: `T${gsn}`, update_id: `u_${gsn}`, hlc: makeHlc(1) },
    },
    {
      id: `${`u_${gsn}`}_1`,
      subject_id: subjectId,
      component: "todo/completed",
      method: "replace",
      data: { value: false, update_id: `u_${gsn}`, hlc: makeHlc(1) },
    },
  ],
});

const mkNoteAction = (gsn: number, subjectId: string): Action => ({
  id: `act_${gsn}`,
  actor_id: "actor_1",
  hlc: makeHlc(1_711_036_800_000, gsn),
  gsn,
  updates: [
    {
      id: `${`u_${gsn}`}_0`,
      subject_id: subjectId,
      component: "note/body",
      method: "replace",
      data: { value: `N${gsn}`, update_id: `u_${gsn}`, hlc: makeHlc(1) },
    },
  ],
});

describe("QueryBuilder.subscribe", () => {
  it("fires when an entity of the builder's source type materializes", async () => {
    const client = createClient({
      serverUrl: "http://localhost:4000",
      actorId: "actor_1",
      schema,
    });

    const builder = client.todo.query();
    const seen: string[] = [];
    const unsub = builder.subscribe(() => seen.push("change"));

    await callApplyAction(client, mkTodoAction(1, "todo_1"), "grp_1");
    expect(seen).toHaveLength(1);

    await callApplyAction(client, mkTodoAction(2, "todo_2"), "grp_1");
    expect(seen).toHaveLength(2);

    unsub();
  });

  it("does not fire for a change to a different model", async () => {
    const client = createClient({
      serverUrl: "http://localhost:4000",
      actorId: "actor_1",
      schema,
    });

    const builder = client.todo.query();
    const seen: string[] = [];
    const unsub = builder.subscribe(() => seen.push("change"));

    await callApplyAction(client, mkNoteAction(1, "note_1"), "grp_1");
    expect(seen).toHaveLength(0);

    unsub();
  });

  it("stops firing after the returned unsubscribe runs", async () => {
    const client = createClient({
      serverUrl: "http://localhost:4000",
      actorId: "actor_1",
      schema,
    });

    const builder = client.todo.query();
    const seen: string[] = [];
    const unsub = builder.subscribe(() => seen.push("change"));

    await callApplyAction(client, mkTodoAction(1, "todo_1"), "grp_1");
    expect(seen).toHaveLength(1);

    unsub();

    await callApplyAction(client, mkTodoAction(2, "todo_2"), "grp_1");
    expect(seen).toHaveLength(1);
  });

  it("refuses a chain over already-materialized rows", () => {
    const builder = buildQueryBuilder([], todo.shape);
    const seen: string[] = [];

    expect(() => builder.subscribe(() => seen.push("change"))).toThrow(
      /no engine binding for a change event/,
    );
    expect(seen).toHaveLength(0);
  });

  it("does not fire for a committed-store write the replica never sees", async () => {
    const storage = createMemoryAdapter();
    const client = createClient({
      serverUrl: "http://localhost:4000",
      actorId: "actor_1",
      storage,
      schema,
    });

    const seen: string[] = [];
    const unsub = client.todo.query().subscribe(() => seen.push("change"));

    const entity: Entity = {
      id: "todo_1",
      model: "todo",
      data: {
        fields: {
          title: { value: "T", update_id: "u", hlc: makeHlc(1) },
          completed: { value: false, update_id: "u", hlc: makeHlc(1) },
        },
      },
      exists: true,
      created_hlc: "1",
      updated_hlc: "1",
      deleted_hlc: null,
      last_gsn: 1,
    };
    await storage.entities.set(entity);

    expect(seen).toHaveLength(0);
    expect(() => unsub()).not.toThrow();
  });
});
