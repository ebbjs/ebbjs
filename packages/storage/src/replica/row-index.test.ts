import { describe, expect, it } from "vitest";
import { makeHlc, type Entity, type FieldValue } from "@ebbjs/core";

import { carriedAfterWrite, createRowIndex, entryOf, isRemovable } from "./row-index";

const leaf = (value: unknown, updateId = "u_1", ms = 1): FieldValue => ({
  value,
  update_id: updateId,
  hlc: makeHlc(ms),
});

const map = (entries: Record<string, FieldValue>): FieldValue => ({ map: entries });

const row = (
  id: string,
  model: string,
  fields: Record<string, FieldValue>,
  overrides: Partial<Entity> = {},
): Entity => ({
  id,
  model,
  data: { fields },
  exists: true,
  created_hlc: makeHlc(1),
  updated_hlc: makeHlc(1),
  deleted_hlc: null,
  last_gsn: 1,
  ...overrides,
});

const link = (as: string, type: string, targetId: string): FieldValue => ({
  map: { [as]: { map: { [type]: { map: { [targetId]: leaf(true) } } } } },
});

const membership = (groupId: string, entityId: string): FieldValue => ({
  value: { group_id: groupId, entity_id: entityId },
  update_id: "u_membership",
  hlc: makeHlc(1),
});

describe("row index: removability follows from shape", () => {
  it("lets a map-shaped user component leave memory", () => {
    expect(isRemovable("doc/content", map({ run_1: leaf("body") }))).toBe(true);
  });

  it("keeps an atomic leaf resident while the row is held", () => {
    expect(isRemovable("doc/title", leaf("Hello"))).toBe(false);
  });

  it("keeps ebb/link resident although its value is a map", () => {
    expect(isRemovable("ebb/link", link("author", "wrote", "user_1"))).toBe(false);
  });

  it("keeps any other map-shaped ebb component resident", () => {
    expect(isRemovable("ebb/something", map({ key: leaf(true) }))).toBe(false);
  });

  it("lets a map nested under a user component leave with its component", () => {
    expect(isRemovable("doc/structure", map({ outer: map({ inner: leaf(1) }) }))).toBe(true);
  });

  it("decides per row: one component name follows the value in hand", () => {
    expect(isRemovable("doc/body", map({ run_1: leaf("body") }))).toBe(true);
    expect(isRemovable("doc/body", leaf("body"))).toBe(false);
  });

  it("consults the ebb/ prefix before the shape: a map-shaped ebb value is not removable", () => {
    // The order is the proof: this value passes the shape test, so only the
    // prefix running first answers "not removable".
    expect(isRemovable("ebb/map_shaped", map({ key: leaf(true) }))).toBe(false);
  });

  it("has entryOf keep exactly the non-removable values and still name every component", () => {
    const fields = {
      title: leaf("Hello"),
      content: map({ run_1: leaf("body") }),
      link: link("author", "wrote", "user_1"),
    };
    const entry = entryOf(row("e_1", "doc", fields));

    expect(entry.fields).toEqual({ title: leaf("Hello"), link: link("author", "wrote", "user_1") });
    expect(entry.components).toEqual(["doc/title", "doc/content", "ebb/link"]);
    // The carried set names what the row bears; only the removable member's
    // value is left to the value cache.
    expect(isRemovable("doc/content", fields.content)).toBe(true);
    expect(isRemovable("doc/title", fields.title)).toBe(false);
  });
});

describe("row index: entryOf", () => {
  it("keeps leaf and platform values and names a map-shaped user component without its value", () => {
    const entry = entryOf(
      row("e_1", "doc", {
        title: leaf("Hello"),
        content: map({ run_1: leaf("body") }),
        link: link("author", "wrote", "user_1"),
      }),
      { "doc/title": 2, "doc/content": 3, "ebb/link": 1 },
    );

    expect(entry.fields).toEqual({
      title: leaf("Hello"),
      link: link("author", "wrote", "user_1"),
    });
    expect(entry.components).toEqual(["doc/title", "doc/content", "ebb/link"]);
    expect(entry.versions).toEqual({ "doc/title": 2, "doc/content": 3, "ebb/link": 1 });
    expect(entry.edges).toEqual([{ as: "author", type: "wrote", targetId: "user_1" }]);
  });

  it("names a platform row's membership and carries its atomic value", () => {
    const entry = entryOf(row("m_1", "ebb", { membership: membership("grp_1", "e_1") }));

    expect(entry.membership).toEqual({ groupId: "grp_1", entityId: "e_1" });
    expect(entry.fields).toEqual({ membership: membership("grp_1", "e_1") });
  });

  it("keeps a tombstone's components and fields but contributes no edge or membership", () => {
    const entry = entryOf(
      row(
        "e_1",
        "doc",
        {
          title: leaf("Gone"),
          link: link("author", "wrote", "user_1"),
          membership: membership("grp_1", "e_1"),
        },
        { deleted_hlc: makeHlc(9) },
      ),
    );

    expect(entry.deleted).toBe(true);
    expect(entry.deletedHlc).toBe(makeHlc(9));
    expect(entry.components).toEqual(["doc/title", "ebb/link", "doc/membership"]);
    expect(Object.keys(entry.fields)).toEqual(["title", "link", "membership"]);
    expect(entry.edges).toEqual([]);
    expect(entry.membership).toBeNull();
  });
});

describe("row index: the carried set a write leaves", () => {
  it("keeps a component the row cannot state for itself", () => {
    // `body`'s value is out of memory, so the row has no field to derive it
    // from and only the previous set can name it (ADR 0007 decision 7).
    const written = row("doc_1", "doc", { title: leaf("Edited") });

    expect(carriedAfterWrite(["doc/title", "doc/body"], written, [])).toEqual([
      "doc/title",
      "doc/body",
    ]);
  });

  it("lets a drop clear a member, and appends a component the write states", () => {
    const written = row("doc_1", "doc", { title: leaf("Edited"), notes: leaf("One") });

    expect(carriedAfterWrite(["doc/title", "doc/body"], written, ["doc/body"])).toEqual([
      "doc/title",
      "doc/notes",
    ]);
  });

  it("names a carried component against the row's model", () => {
    // A component is `<model>/<field>`, so a renamed row renames its members
    // rather than losing them.
    const adopted = row("e_1", "page", { title: leaf("One") });

    expect(carriedAfterWrite(["doc/title", "doc/body"], adopted, [])).toEqual([
      "page/title",
      "page/body",
    ]);
  });

  it("names one member once when the row states what it already carried", () => {
    const written = row("doc_1", "doc", { title: leaf("Edited") });

    expect(carriedAfterWrite(["doc/title"], written, [])).toEqual(["doc/title"]);
    expect(carriedAfterWrite([], written, [])).toEqual(["doc/title"]);
  });
});

describe("row index: lookups", () => {
  it("answers model, component, edge, group and entity reads ascending", () => {
    const index = createRowIndex();
    index.set(
      entryOf(
        row("src_2", "page", {
          link: {
            map: {
              author: { map: { wrote: { map: { tgt_2: leaf(true), tgt_1: leaf(true) } } } },
            },
          },
        }),
      ),
    );
    index.set(entryOf(row("src_1", "page", { link: link("author", "wrote", "tgt_1") })));
    index.set(entryOf(row("m_1", "ebb", { membership: membership("grp_1", "e_2") })));
    index.set(entryOf(row("m_2", "ebb", { membership: membership("grp_1", "e_1") })));

    expect(index.idsOfModel("page")).toEqual(["src_1", "src_2"]);
    expect(index.idsOfModel("missing")).toEqual([]);
    expect(index.idsWithComponent("ebb/link")).toEqual(["src_1", "src_2"]);
    expect(index.edgeSources("author", "wrote", "tgt_1")).toEqual(["src_1", "src_2"]);
    expect(index.edgeTargets("author", "wrote", "src_2")).toEqual(["tgt_1", "tgt_2"]);
    expect(index.groupMembers("grp_1")).toEqual(["e_1", "e_2"]);
    expect(index.entityGroups("e_1")).toEqual(["grp_1"]);
    expect(index.membershipRows("e_1")).toEqual([
      { membershipId: "m_2", groupId: "grp_1", entityId: "e_1" },
    ]);
    expect(index.membershipRows()).toEqual([
      { membershipId: "m_1", groupId: "grp_1", entityId: "e_2" },
      { membershipId: "m_2", groupId: "grp_1", entityId: "e_1" },
    ]);
    expect(index.entries().map((entry) => entry.id)).toEqual(["m_1", "m_2", "src_1", "src_2"]);
  });

  it("deduplicates ids two membership rows file under the same group", () => {
    const index = createRowIndex();
    index.set(entryOf(row("m_1", "ebb", { membership: membership("grp_1", "e_1") })));
    index.set(entryOf(row("m_2", "ebb", { membership: membership("grp_1", "e_1") })));

    expect(index.groupMembers("grp_1")).toEqual(["e_1"]);
    expect(index.membershipRows("e_1").map((entry) => entry.membershipId)).toEqual(["m_1", "m_2"]);
  });

  it("is deterministic for a membership with several entities' rows", () => {
    const index = createRowIndex();
    index.set(entryOf(row("m_b", "ebb", { membership: membership("grp_b", "e_1") })));
    index.set(entryOf(row("m_a", "ebb", { membership: membership("grp_a", "e_1") })));

    expect(index.membershipRows("e_1")).toEqual([
      { membershipId: "m_a", groupId: "grp_a", entityId: "e_1" },
      { membershipId: "m_b", groupId: "grp_b", entityId: "e_1" },
    ]);
  });

  it("answers every live membership row, across groups and entities", () => {
    const index = createRowIndex();
    index.set(entryOf(row("m_2", "ebb", { membership: membership("grp_1", "e_1") })));
    index.set(entryOf(row("m_1", "ebb", { membership: membership("grp_2", "e_2") })));
    index.set(entryOf(row("e_1", "todo", { title: leaf("One") })));
    index.set(
      entryOf(
        row("m_3", "ebb", { membership: membership("grp_2", "e_1") }, { deleted_hlc: makeHlc(9) }),
      ),
    );

    expect(index.membershipRows()).toEqual([
      { membershipId: "m_2", groupId: "grp_1", entityId: "e_1" },
      { membershipId: "m_1", groupId: "grp_2", entityId: "e_2" },
    ]);
    expect(index.membershipRows("e_missing")).toEqual([]);
  });
});

describe("row index: set diffs", () => {
  it("moves a row between models and component sets in one set", () => {
    const index = createRowIndex();
    index.set(entryOf(row("e_1", "todo", { title: leaf("One") })));
    expect(index.idsOfModel("todo")).toEqual(["e_1"]);
    expect(index.idsWithComponent("todo/title")).toEqual(["e_1"]);

    index.set(entryOf(row("e_1", "note", { body: leaf("Two") })));

    expect(index.idsOfModel("todo")).toEqual([]);
    expect(index.idsOfModel("note")).toEqual(["e_1"]);
    expect(index.idsWithComponent("todo/title")).toEqual([]);
    expect(index.idsWithComponent("note/body")).toEqual(["e_1"]);
  });

  it("withdraws a dropped edge and a removed membership", () => {
    const index = createRowIndex();
    index.set(
      entryOf(
        row("src_1", "page", {
          link: link("author", "wrote", "tgt_1"),
          membership: membership("grp_1", "e_1"),
        }),
      ),
    );
    index.set(entryOf(row("src_1", "page", { marker: leaf(true) })));

    expect(index.edgeSources("author", "wrote", "tgt_1")).toEqual([]);
    expect(index.groupMembers("grp_1")).toEqual([]);
    expect(index.entityGroups("e_1")).toEqual([]);
  });

  it("withdraws edges and membership when a row is tombstoned but keeps its components", () => {
    const index = createRowIndex();
    index.set(
      entryOf(
        row("src_1", "page", {
          link: link("author", "wrote", "tgt_1"),
          membership: membership("grp_1", "e_1"),
        }),
      ),
    );
    index.set(
      entryOf(
        row(
          "src_1",
          "page",
          {
            link: link("author", "wrote", "tgt_1"),
            membership: membership("grp_1", "e_1"),
          },
          { deleted_hlc: makeHlc(9) },
        ),
      ),
    );

    expect(index.edgeSources("author", "wrote", "tgt_1")).toEqual([]);
    expect(index.groupMembers("grp_1")).toEqual([]);
    expect(index.idsWithComponent("ebb/link")).toEqual(["src_1"]);
    expect(index.idsOfModel("page")).toEqual(["src_1"]);
  });

  it("removes and clears every lookup", () => {
    const index = createRowIndex();
    index.set(entryOf(row("e_1", "todo", { title: leaf("One") })));
    index.remove("e_1");
    expect(index.entries()).toEqual([]);
    expect(index.idsOfModel("todo")).toEqual([]);
    expect(index.idsWithComponent("todo/title")).toEqual([]);

    index.set(entryOf(row("e_2", "todo", { title: leaf("Two") })));
    index.clear();
    expect(index.entries()).toEqual([]);
    expect(index.get("e_2")).toBeUndefined();
  });
});

describe("row index: bytes and pooled strings", () => {
  it("retains nothing when empty, and counts the derived maps", () => {
    const index = createRowIndex();
    expect(index.bytes()).toBe(0);

    index.set(entryOf(row("e_1", "todo", { title: leaf("One") })));
    expect(index.bytes()).toBeGreaterThan(0);
  });

  it("releases every id and component once no live row references them", () => {
    const index = createRowIndex();
    index.set(entryOf(row("src_1", "page", { link: link("author", "wrote", "tgt_1") })));
    index.remove("src_1");

    expect(index.bytes()).toBe(0);
  });

  it("keeps an entity id alive while a membership row still files it", () => {
    const index = createRowIndex();
    index.set(entryOf(row("e_1", "todo", { title: leaf("One") })));
    index.set(entryOf(row("m_1", "ebb", { membership: membership("grp_1", "e_1") })));

    index.remove("e_1");
    expect(index.get("e_1")).toBeUndefined();
    expect(index.membershipRows("e_1").map((entry) => entry.membershipId)).toEqual(["m_1"]);
    expect(index.bytes()).toBeGreaterThan(0);

    index.remove("m_1");
    expect(index.bytes()).toBe(0);
  });

  it("clears every pool and lookup", () => {
    const index = createRowIndex();
    index.set(entryOf(row("e_1", "todo", { title: leaf("One") })));
    index.clear();
    expect(index.bytes()).toBe(0);
    expect(index.entries()).toEqual([]);
  });

  it("balances retained handles across overwrites, membership churn and removals", () => {
    const index = createRowIndex();
    for (let step = 0; step < 40; step += 1) {
      index.set(
        entryOf(
          row(`r_${step % 9}`, step % 2 === 0 ? "page" : "doc", {
            title: leaf(`Title ${step}`),
            link: link("parent", "page", `t_${step % 5}`),
          }),
        ),
      );
      if (step % 3 === 0) {
        index.set(
          entryOf(
            row(`m_${step % 4}`, "ebb", {
              membership: membership(`g_${step % 2}`, `r_${step % 9}`),
            }),
          ),
        );
      }
      if (step % 4 === 0) index.remove(`r_${(step + 2) % 9}`);
      if (step % 5 === 0) index.remove(`m_${(step + 1) % 4}`);
    }

    for (let indexOfRow = 0; indexOfRow < 9; indexOfRow += 1) index.remove(`r_${indexOfRow}`);
    for (let membershipOfRow = 0; membershipOfRow < 4; membershipOfRow += 1) {
      index.remove(`m_${membershipOfRow}`);
    }
    expect(index.entries()).toEqual([]);
    expect(index.bytes()).toBe(0);
  });
});
