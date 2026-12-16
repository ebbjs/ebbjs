/**
 * Evidence for #973: component existence is the carried set, not the values the
 * replica happens to hold.
 *
 * The acceptance sentence is "loading or removing a value leaves `has` and
 * `components` unchanged" (ADR 0007 decision 7). At the client seam that is two
 * separately-owned facts meeting: a read is what installs a value and takes a
 * claim on it, while `has` / `hasNot` dispatch on `replica.components` — the row
 * index's carried set — and never read a value.
 *
 * Each test names the half it pins, because the two must not be confused:
 *
 * - **carried set** — which components a row bears, read from the row index's
 *   entry. A residency move must not touch it; only a `drop` may.
 * - **residency** — whether one value is in memory right now. It is the hold
 *   table's answer, it moves on a read and on a grace-period expiry, and it is
 *   the only thing those moves change.
 *
 * The limit of the surface today is where a row's component name comes from. A
 * store read hands over a whole row, so a component's name and its value arrive
 * together, and the state this file drives it into — named in the carried set,
 * value not in memory — is reached from below, by letting the grace period drop
 * the value. #977's row-list load is also able to name a component from the
 * record alone (a `components` member with no `fields` entry), which is the
 * shape a non-writer mirrors (#986); nothing here needs it to hold.
 *
 * The body is declared `e.map(...)`, so it is map-shaped and therefore a value
 * ADR 0007 says may leave memory. The title is an atomic leaf, the value a
 * filter or sort reads, so it stays in the entry for as long as the row does.
 *
 * `a write to a sibling component does not shrink the set` was written against
 * the bug it fixes: the write path used to rebuild the entry from the resident
 * row, so a write to another component dropped a map value that had left
 * memory. `carriedAfterWrite` closed that, and the test now pins the fix.
 */

import { describe, expect, it } from "vitest";
import { Type } from "@sinclair/typebox";
import {
  makeHlc,
  type Action,
  type ComponentName,
  type FieldValue,
  type Update,
} from "@ebbjs/core";
import { createMemoryAdapter } from "@ebbjs/storage/memory";

import { defineModel, defineSchema, e } from "@ebbjs/schema";
import { createClient } from "../client";
import type { SyncClientOptions } from "../types";
import { callApplyAction, flushTasks, jsonResponse, waitFor } from "../test-utils";

type Client = ReturnType<typeof harness>["client"];

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

/** A client on a memory adapter. Nothing here needs the live stream. */
function harness(opts: Omit<SyncClientOptions, "serverUrl" | "actorId" | "schema"> = {}) {
  const fetchImpl = (async (): Promise<Response> => jsonResponse({})) as typeof fetch;
  const client = createClient({
    serverUrl: "http://x",
    actorId: "actor_1",
    storage: createMemoryAdapter(),
    schema,
    fetchImpl,
    ...opts,
  });
  return { client };
}

// ---------------------------------------------------------------------------
// A model with one atomic field and one map-shaped one
// ---------------------------------------------------------------------------

/** One keyed entry: the body is a map of these, never one large value. */
const EntrySchema = Type.Object({ text: Type.String() });

const doc = defineModel("doc", {
  title: e.string(),
  // Map-shaped, so ADR 0007 lets the value leave memory. Declared as `e.map`
  // rather than `e.log` because a log refuses a `drop`, and the last case here
  // needs the one operation that legitimately moves the carried set.
  body: e.map(EntrySchema),
});

const schema = defineSchema({ models: { doc }, version: 1 });

const TITLE: ComponentName = "doc/title";
const BODY: ComponentName = "doc/body";

const HLC_A = makeHlc(1_711_036_800_000);

const leaf = (value: unknown, updateId: string): FieldValue => ({
  value,
  update_id: updateId,
  hlc: HLC_A,
});

/** A map-shaped component value: one entry per key, the wire's map shape. */
const mapOf = (entries: Record<string, FieldValue>): FieldValue => ({ map: entries });

const title = (text: string, updateId = "u_title"): FieldValue => leaf(text, updateId);
const body = (text: string, updateId = "u_body"): FieldValue =>
  mapOf({ run_1: leaf({ text }, updateId) });

/** One inbound Action: the row's create and one write per component. */
const seedDoc = (gsn: number, id: string, fields: Record<string, FieldValue>): Action => {
  const hlc = makeHlc(1_711_036_800_000 + gsn);
  return {
    id: `a_${gsn}`,
    actor_id: "actor_1",
    hlc,
    gsn,
    updates: [
      {
        id: `u_${gsn}_create`,
        subject_id: id,
        model: "doc",
        method: "create",
        hlc,
        data: null,
      },
      ...Object.entries(fields).map(
        ([name, value]): Update => ({
          id: `u_${gsn}_${name}`,
          subject_id: id,
          component: `doc/${name}`,
          method: "merge",
          data: value,
        }),
      ),
    ],
  };
};

/** One inbound Action that detaches a component from a row it does not delete. */
const dropComponent = (gsn: number, id: string, component: ComponentName): Action => ({
  id: `a_${gsn}`,
  actor_id: "actor_1",
  hlc: makeHlc(1_711_036_800_000 + gsn),
  gsn,
  updates: [
    {
      id: `u_${gsn}_drop`,
      subject_id: id,
      component,
      method: "drop",
      data: null,
    },
  ],
});

const ids = async (chain: PromiseLike<readonly { readonly id: string }[]>): Promise<string[]> =>
  (await chain).map((row) => row.id).sort();

// ---------------------------------------------------------------------------
// Driving one install and one expiry
// ---------------------------------------------------------------------------

/**
 * Reaching a body whose value no hold or grace covers, installed by a store
 * read.
 *
 * A map body applied by the log enters grace with no hold, and evicting the row
 * then reading it back exercises the store-installed path too. The read runs on
 * `.select({})` throughout, because a projection would take a hold on the body
 * and so re-install the very value under test.
 */
const evictAndReadBack = async (client: Client, docId: string): Promise<void> => {
  client.replica.evict([docId]);
  await client.replica.read(docId, [BODY, TITLE]);
  const installed = await client.doc.get(docId);
  expect(Object.keys(installed?.body ?? {})).toEqual(["run_1"]);
  expect(client.replica.isComponentResident(docId, BODY)).toBe(true);
  expect(client.replica.isComponentResident(docId, TITLE)).toBe(true);
};

/** Wait out the body's grace period. The title is an entry value, so it stays. */
const expireBody = async (client: Client, docId: string): Promise<void> => {
  await waitFor(() => !client.replica.isComponentResident(docId, BODY));
  expect(client.replica.isComponentResident(docId, TITLE)).toBe(true);
};

// ---------------------------------------------------------------------------
// The acceptance sentence
// ---------------------------------------------------------------------------

describe("the carried set is not the resident set (#973)", () => {
  const docId = "doc_1";

  const seed = async (client: Client): Promise<void> => {
    await callApplyAction(client, seedDoc(1, docId, { title: title("One"), body: body("hello") }));
  };

  it("carried set: `has` finds the same row before, during and after a map value's residency", async () => {
    const { client } = harness({ residencyTtlMs: 10 });
    await seed(client);
    // A row carrying no body: `has("body")` has to be able to exclude it, or
    // the predicate would pass by matching every row of the model.
    await callApplyAction(client, seedDoc(2, "doc_2", { title: title("Two", "u_title_2") }));

    // The acceptance sentence, verbatim: loading or removing a value leaves
    // `has` and `components` unchanged.
    const found = async (): Promise<{ title: string[]; body: string[] }> => ({
      title: await ids(client.doc.query().select({}).has("title")),
      body: await ids(client.doc.query().select({}).has("body")),
    });

    const applied = await found();
    expect(applied).toEqual({ title: ["doc_1", "doc_2"], body: [docId] });

    await evictAndReadBack(client, docId);
    const installed = await found();

    await expireBody(client, docId);
    const expired = await found();

    expect(installed).toEqual(applied);
    expect(expired).toEqual(applied);
    // The dispatch half is the index's: `has` compiles to one existence
    // predicate per component, resolved against `replica.components`.
    expect(client.doc.query().select({}).has("body").toQuery().groups).toEqual([
      [{ kind: "existence", component: BODY, present: true }],
    ]);
  });

  it("carried set: `hasNot` keeps the same complement across a map value's install and expiry", async () => {
    const { client } = harness({ residencyTtlMs: 10 });
    await callApplyAction(client, seedDoc(1, docId, { title: title("One"), body: body("hello") }));
    // A second row that carries no body at all: it is what `hasNot(body)` is
    // supposed to keep, so the complement is a set with a member to lose.
    await callApplyAction(client, seedDoc(2, "doc_2", { title: title("Two", "u_title_2") }));
    // And a third that carries a body but no title, so `hasNot(title)` is a
    // complement with a member too.
    await callApplyAction(client, seedDoc(3, "doc_3", { body: body("only a body", "u_body_3") }));

    const complement = async (): Promise<{ title: string[]; body: string[] }> => ({
      title: await ids(client.doc.query().select({}).hasNot("title")),
      body: await ids(client.doc.query().select({}).hasNot("body")),
    });

    const applied = await complement();
    expect(applied).toEqual({ title: ["doc_3"], body: ["doc_2"] });

    await evictAndReadBack(client, docId);
    const installed = await complement();

    await expireBody(client, docId);
    const expired = await complement();

    // The body's value left memory; the body's existence did not, so the row
    // neither joins nor leaves the complement.
    expect(installed).toEqual(applied);
    expect(expired).toEqual(applied);
  });

  it("carried set: `components()` names the row while the value is held and after it is gone", async () => {
    const { client } = harness({ residencyTtlMs: 10 });
    await seed(client);

    const named = async (): Promise<{
      body: readonly string[];
      title: readonly string[];
    }> => ({
      body: client.replica.components(BODY),
      title: client.replica.components(TITLE),
    });
    expect(await named()).toEqual({ body: [docId], title: [docId] });

    await evictAndReadBack(client, docId);
    const held = await named();
    expect(client.replica.isComponentResident(docId, BODY)).toBe(true);

    await expireBody(client, docId);
    const gone = await named();
    expect(client.replica.isComponentResident(docId, BODY)).toBe(false);

    // The carried set never becomes "what I hold": it answers the same before,
    // during and after the value's residency.
    expect(held).toEqual({ body: [docId], title: [docId] });
    expect(gone).toEqual(held);
  });

  it("carried set: a write to a sibling component does not shrink the set to what is resident", async () => {
    const { client } = harness({ residencyTtlMs: 10 });
    await callApplyAction(client, seedDoc(1, docId, { title: title("One"), body: body("hello") }));
    await evictAndReadBack(client, docId);
    await expireBody(client, docId);
    // The value is out of memory and the row still carries the component: the
    // three cases above prove that half.
    expect(client.replica.components(BODY)).toEqual([docId]);

    // A write that names only the title. Nothing here touches the body, and
    // ADR 0007 decision 7 says the carried set never depends on whether a value
    // is in memory, so the body must still be carried afterwards.
    await callApplyAction(client, seedDoc(2, docId, { title: title("Two", "u_title_2") }));

    expect(client.replica.components(TITLE)).toEqual([docId]);
    expect(client.replica.components(BODY)).toEqual([docId]);
    expect(await ids(client.doc.query().select({}).has("body"))).toEqual([docId]);
  });

  it("residency: a grace-period drop journals nothing, so no subscription is dispatched", async () => {
    const { client } = harness({ residencyTtlMs: 10 });
    await seed(client);
    await evictAndReadBack(client, docId);

    // A result whose read set is the title alone, so the body is no dependency
    // of this read and its residency is free to move underneath it.
    const store = client.doc.query().select({ title: true }).result();
    let notified = 0;
    const unsubscribe = store.subscribe(() => {
      notified += 1;
    });
    await waitFor(() => store.getSnapshot().status === "current");

    // Re-take the body's claim now that the result is settled, so the grace
    // period the assertions below watch starts here rather than during setup.
    await client.replica.read(docId, [BODY]);
    expect(client.replica.isComponentResident(docId, BODY)).toBe(true);
    await flushTasks();
    notified = 0;

    const revision = client.replica.revision;

    await expireBody(client, docId);
    await flushTasks();

    // A value leaving memory is not a change a reader can observe in content:
    // the revision stands still and the journal stays empty, so a subscription
    // that dispatches on `changesSince` hears nothing at all.
    expect(client.replica.revision).toBe(revision);
    expect(client.replica.changesSince(revision)).toEqual([]);
    expect(store.getSnapshot().status).toBe("current");
    expect(notified).toBe(0);

    // The counter above is live: a write the result does read reaches it, so
    // `notified === 0` says the expiry dispatched nothing rather than that
    // nothing dispatches.
    await callApplyAction(client, seedDoc(2, docId, { title: title("Two", "u_title_2") }));
    await waitFor(() => notified > 0);
    expect(store.getSnapshot().data?.map((row) => row.title)).toEqual(["Two"]);

    unsubscribe();
  });
});

// ---------------------------------------------------------------------------
// A row this instance never applied
// ---------------------------------------------------------------------------

describe("a row the store supplies rather than the log", () => {
  it("carried set: a value that only the store ever supplied is still named after it is gone", async () => {
    const { client } = harness({ residencyTtlMs: 10 });
    const docId = "doc_stored";
    // The durable row, and nothing else: this instance never applied an Action
    // for it, so the component names it reads are the store row's.
    await client.storage.entities.set({
      id: docId,
      model: "doc",
      data: {
        fields: { title: title("Stored"), body: body("from the store") },
      },
      exists: true,
      created_hlc: HLC_A,
      updated_hlc: HLC_A,
      deleted_hlc: null,
      last_gsn: 1,
    });

    expect(await client.doc.get(docId)).toBeNull();
    await client.replica.read(docId, [BODY, TITLE]);
    const installed = await client.doc.get(docId);
    expect(Object.keys(installed?.body ?? {})).toEqual(["run_1"]);

    const named = async (): Promise<{
      body: readonly string[];
      title: readonly string[];
    }> => ({
      body: client.replica.components(BODY),
      title: client.replica.components(TITLE),
    });
    const held = await named();
    expect(held).toEqual({ body: [docId], title: [docId] });

    await expireBody(client, docId);

    // The value is gone and the component is not. This build's store read hands
    // over a whole row, so the name and the value arrive together; a row list
    // that carries the name without the value (#977) would prove the same
    // contract without that coincidence.
    expect(await named()).toEqual(held);
    expect(await ids(client.doc.query().select({}).has("body"))).toEqual([docId]);
    expect(await ids(client.doc.query().select({}).has("title"))).toEqual([docId]);
  });

  it("carried set: evicting the row moves the set, which is why evict is not the residency mechanism", async () => {
    const { client } = harness();
    const docId = "doc_1";
    await callApplyAction(client, seedDoc(1, docId, { title: title("One"), body: body("hello") }));
    const revision = client.replica.revision;

    client.replica.evict([docId]);

    // `evict` is a row leaving the replica, not a value leaving memory: the
    // entry, and with it the carried set, goes and the move is journaled. So
    // the carried-but-not-resident state this file pins cannot be reached by
    // evicting — only by a value's grace period ending, which is what every
    // other case here drives.
    expect(client.replica.components(BODY)).toEqual([]);
    expect(client.replica.components(TITLE)).toEqual([]);
    expect(await ids(client.doc.query().select({}).has("body"))).toEqual([]);
    const journal = client.replica.changesSince(revision);
    expect(journal).toHaveLength(1);
    expect(journal[0]).toMatchObject({ kind: "membership", membership: "left", models: ["doc"] });
  });
});

// ---------------------------------------------------------------------------
// The one operation that does move the carried set
// ---------------------------------------------------------------------------

describe("a dropped component", () => {
  const docId = "doc_1";

  it("carried set: a drop moves the set that an expiry leaves alone", async () => {
    const { client } = harness();
    await callApplyAction(client, seedDoc(1, docId, { title: title("One"), body: body("hello") }));
    // A second row kept out of `has("body")` and inside `hasNot("title")`, so
    // both predicates have a member to keep when the drop lands.
    await callApplyAction(client, seedDoc(2, "doc_2", { body: body("only a body", "u_body_2") }));
    expect(client.replica.components(BODY)).toEqual([docId, "doc_2"]);

    const revision = client.replica.revision;
    await callApplyAction(client, dropComponent(3, docId, BODY));

    // Not residency: existence. The row loses the component it carried, which
    // is a journaled change naming exactly that, unlike an expiry's silence.
    expect(client.replica.components(BODY)).toEqual(["doc_2"]);
    expect(client.replica.components(TITLE)).toEqual([docId]);

    expect(await ids(client.doc.query().select({}).has("body"))).toEqual(["doc_2"]);
    expect(await ids(client.doc.query().select({}).has("title"))).toEqual([docId]);
    expect(await ids(client.doc.query().select({}).hasNot("body"))).toEqual([docId]);
    expect(await ids(client.doc.query().select({}).hasNot("title"))).toEqual(["doc_2"]);

    // The row itself did not move: a drop detaches a value, it does not remove
    // the row (ADR 0002).
    expect(client.replica.get(docId)).toBeDefined();

    const journal = client.replica.changesSince(revision);
    expect(journal).toHaveLength(1);
    expect(journal[0]?.delta.existence.removed).toEqual([BODY]);
  });
});
