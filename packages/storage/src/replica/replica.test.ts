import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  componentName,
  ebbComponent,
  isFieldMap,
  makeHlc,
  type Action,
  type ComponentName,
  type Entity,
  type FieldValue,
  type Update,
} from "@ebbjs/core";

import { REPLICA_RECORD_FORMAT } from "../internal/replica-record";
import type { ReplicaRecord } from "../types/replica-store";
import { MissingComponentError } from "./missing-component-error";
import { createReplica } from "./replica";
import { entryOf } from "./row-index";
import type { ChangeDelta, Replica, ReplicaOptions } from "./types";

const leaf = (value: unknown, updateId: string, ms: number): FieldValue => ({
  value,
  update_id: updateId,
  hlc: makeHlc(ms),
});

const map = (entries: Record<string, FieldValue>): FieldValue => ({ map: entries });

interface WriteSpec {
  readonly actionId: string;
  readonly updateId: string;
  readonly entityId?: string;
  readonly model?: string;
  readonly gsn?: number;
  readonly ms?: number;
  readonly fields: Record<string, FieldValue>;
  /** The component a keyed (map) field is written under; `ebb/link` for edges. */
  readonly keyedComponent?: ComponentName;
}

/** One component Update per fixture field; a keyed component always merges. */
const componentUpdates = (spec: WriteSpec, method: "merge" | "replace"): Update[] =>
  Object.entries(spec.fields).map(([field, value]) => {
    const keyed = isFieldMap(value);
    return {
      id: `${spec.updateId}_${field}`,
      subject_id: spec.entityId ?? "e_1",
      component: keyed
        ? (spec.keyedComponent ?? componentName(spec.model ?? "todo", field))
        : componentName(spec.model ?? "todo", field),
      method: keyed ? "merge" : method,
      data: value,
    };
  });

/** A row put: the row's create, then one `replace` (or keyed `merge`) per field. */
const put = (spec: WriteSpec): Action => {
  const hlc = makeHlc(spec.ms ?? 1);
  return {
    id: spec.actionId,
    actor_id: "user_1",
    hlc,
    gsn: spec.gsn ?? 1,
    updates: [
      {
        id: `${spec.updateId}_create`,
        subject_id: spec.entityId ?? "e_1",
        model: spec.model ?? "todo",
        method: "create",
        hlc,
        data: null,
      },
      ...componentUpdates(spec, "replace"),
    ],
  };
};

/** The row create: the row's model and creation time, and no component. */
const create = (spec: Omit<WriteSpec, "fields">): Action => {
  const hlc = makeHlc(spec.ms ?? 1);
  return {
    id: spec.actionId,
    actor_id: "user_1",
    hlc,
    gsn: spec.gsn ?? 1,
    updates: [
      {
        id: spec.updateId,
        subject_id: spec.entityId ?? "e_1",
        model: spec.model ?? "todo",
        method: "create",
        hlc,
        data: null,
      },
    ],
  };
};

const patch = (spec: WriteSpec): Action => ({
  id: spec.actionId,
  actor_id: "user_1",
  hlc: makeHlc(spec.ms ?? 1),
  gsn: spec.gsn ?? 1,
  updates: componentUpdates(spec, "merge"),
});

const remove = (spec: Omit<WriteSpec, "fields">): Action => ({
  id: spec.actionId,
  actor_id: "user_1",
  hlc: makeHlc(spec.ms ?? 1),
  gsn: spec.gsn ?? 1,
  updates: [
    {
      id: spec.updateId,
      subject_id: spec.entityId ?? "e_1",
      method: "delete",
      data: null,
    },
  ],
});

/** One `drop` per fixture field. A drop for a row with no base is an orphan. */
const drop = (spec: WriteSpec): Action => ({
  id: spec.actionId,
  actor_id: "user_1",
  hlc: makeHlc(spec.ms ?? 1),
  gsn: spec.gsn ?? 1,
  updates: Object.keys(spec.fields).map((field) => ({
    id: `${spec.updateId}_${field}`,
    subject_id: spec.entityId ?? "e_1",
    component: componentName(spec.model ?? "todo", field),
    method: "drop" as const,
    data: null,
  })),
});

/** A `page` row carrying one live edge: `sourceId` —author/wrote→ `targetId`. */
const relationship = (
  actionId: string,
  sourceId: string,
  targetId: string,
  gsn: number,
  ms: number,
): Action =>
  put({
    actionId,
    updateId: `u_${sourceId}`,
    entityId: sourceId,
    model: "page",
    gsn,
    ms,
    fields: {
      link: {
        map: {
          author: {
            map: {
              wrote: { map: { [targetId]: leaf(true, `u_${sourceId}`, ms) } },
            },
          },
        },
      },
    },
    keyedComponent: ebbComponent("link"),
  });

/** A materialized `ebb/membership` row putting `entityId` in `groupId`. */
const membership = (
  actionId: string,
  rowId: string,
  groupId: string,
  entityId: string,
  gsn: number,
  ms: number,
): Action =>
  put({
    actionId,
    updateId: `u_${rowId}`,
    entityId: rowId,
    model: "ebb",
    gsn,
    ms,
    fields: {
      membership: leaf({ entity_id: entityId, group_id: groupId }, `u_${rowId}`, ms),
    },
  });

const ingest = (replica: Replica, write: Action, position: number): number =>
  replica.ingest(write, write.updates, position);

/**
 * A change that moved nothing. Every journal entry states all three parts, so a
 * value-only write carries this instead of omitting the movement.
 */
const noMovement: ChangeDelta = {
  edges: [],
  existence: { added: [], removed: [] },
  membership: { before: null, after: null },
};

/** A movement in which `parts` moved and every other part is empty. */
const moved = (parts: Partial<ChangeDelta>): ChangeDelta => ({ ...noMovement, ...parts });

const entity = (overrides: Partial<Entity> = {}): Entity => ({
  id: "e_1",
  model: "todo",
  data: { fields: {} },
  exists: true,
  created_hlc: makeHlc(1),
  updated_hlc: makeHlc(1),
  deleted_hlc: null,
  last_gsn: 1,
  ...overrides,
});

/** A record from hand-built rows: the row list a replica would persist. */
const recordOf = (
  rows: readonly Entity[],
  overrides: Partial<ReplicaRecord> = {},
): ReplicaRecord => ({
  format: REPLICA_RECORD_FORMAT,
  position: 0,
  revision: 1,
  entries: rows.map((row) => entryOf(row)),
  ...overrides,
});

describe("replica: durable apply", () => {
  it("materializes a put into the base and the model index", () => {
    const replica = createReplica();
    expect(
      ingest(
        replica,
        put({
          actionId: "a_1",
          updateId: "u_1",
          ms: 10,
          fields: { title: leaf("Hello", "u_1", 10) },
        }),
        1,
      ),
    ).toBe(1);
    const row = replica.get("e_1");
    expect(row?.model).toBe("todo");
    expect(row?.data.fields.title).toEqual(leaf("Hello", "u_1", 10));
    expect(row?.last_gsn).toBe(1);
    expect(replica.iterate("todo")).toEqual([row]);
    expect(replica.iterate("note")).toEqual([]);
  });

  it("applies a higher-HLC patch and bumps the revision", () => {
    const replica = createReplica();
    ingest(
      replica,
      put({
        actionId: "a_1",
        updateId: "u_1",
        ms: 10,
        fields: { title: leaf("Hello", "u_1", 10) },
      }),
      1,
    );
    expect(
      ingest(
        replica,
        patch({
          actionId: "a_2",
          updateId: "u_2",
          gsn: 2,
          ms: 20,
          fields: { title: leaf("Updated", "u_2", 20) },
        }),
        2,
      ),
    ).toBe(2);
    expect(replica.get("e_1")?.data.fields.title).toEqual(leaf("Updated", "u_2", 20));
  });

  it("stores a lower-HLC patch without bumping the revision", () => {
    const replica = createReplica();
    ingest(
      replica,
      put({
        actionId: "a_1",
        updateId: "u_1",
        ms: 20,
        fields: { title: leaf("Hello", "u_1", 20) },
      }),
      1,
    );
    const before = replica.revision;
    expect(
      ingest(
        replica,
        patch({
          actionId: "a_2",
          updateId: "u_2",
          gsn: 5,
          ms: 10,
          fields: { title: leaf("Older", "u_2", 10) },
        }),
        2,
      ),
    ).toBe(before);
    expect(replica.get("e_1")?.data.fields.title).toEqual(leaf("Hello", "u_1", 20));
    // The row is still stored, so it deep-equals the adapter's delivery.
    expect(replica.get("e_1")?.last_gsn).toBe(5);
  });

  it("retains a tombstone and returns it from get and iterate", () => {
    const replica = createReplica();
    ingest(
      replica,
      put({
        actionId: "a_1",
        updateId: "u_1",
        ms: 20,
        fields: { title: leaf("Hello", "u_1", 20) },
      }),
      1,
    );
    expect(ingest(replica, remove({ actionId: "a_2", updateId: "u_2", gsn: 2, ms: 30 }), 2)).toBe(
      2,
    );
    expect(replica.get("e_1")?.deleted_hlc).toBe(makeHlc(30));
    expect(replica.iterate("todo")).toHaveLength(1);
  });

  it("resurrects a tombstone on a component write", () => {
    const replica = createReplica();
    ingest(
      replica,
      put({
        actionId: "a_1",
        updateId: "u_1",
        ms: 20,
        fields: { title: leaf("Hello", "u_1", 20) },
      }),
      1,
    );
    ingest(replica, remove({ actionId: "a_2", updateId: "u_2", gsn: 2, ms: 30 }), 2);
    expect(
      ingest(
        replica,
        patch({
          actionId: "a_3",
          updateId: "u_3",
          gsn: 3,
          ms: 40,
          fields: { title: leaf("Zombie", "u_3", 40) },
        }),
        3,
      ),
    ).toBe(3);
    expect(replica.get("e_1")?.data.fields.title).toEqual(leaf("Zombie", "u_3", 40));
    expect(replica.get("e_1")?.deleted_hlc).toBeNull();
  });

  it("breaks an equal-HLC tie toward the greater update_id, win and lose", () => {
    const replica = createReplica();
    ingest(
      replica,
      put({
        actionId: "a_seed",
        updateId: "u_seed",
        ms: 50,
        fields: { title: leaf("Seed", "u_seed", 50) },
      }),
      1,
    );
    ingest(
      replica,
      patch({
        actionId: "a_lose",
        updateId: "u_lose",
        gsn: 2,
        ms: 50,
        fields: { title: leaf("Loser", "u_aaa", 50) },
      }),
      2,
    );
    expect(replica.get("e_1")?.data.fields.title).toEqual(leaf("Seed", "u_seed", 50));
    ingest(
      replica,
      patch({
        actionId: "a_win",
        updateId: "u_win",
        gsn: 3,
        ms: 50,
        fields: { title: leaf("Winner", "u_zzz", 50) },
      }),
      3,
    );
    expect(replica.get("e_1")?.data.fields.title).toEqual(leaf("Winner", "u_zzz", 50));
  });

  it("unions a map field, keeping sibling keys", () => {
    const replica = createReplica();
    ingest(
      replica,
      put({
        actionId: "a_1",
        updateId: "u_a",
        ms: 10,
        fields: { content: map({ a: leaf(1, "u_a", 10) }) },
      }),
      1,
    );
    ingest(
      replica,
      patch({
        actionId: "a_2",
        updateId: "u_b",
        gsn: 2,
        ms: 20,
        fields: { content: map({ b: leaf(2, "u_b", 20) }) },
      }),
      2,
    );
    expect(replica.get("e_1")?.data.fields.content).toEqual(
      map({ a: leaf(1, "u_a", 10), b: leaf(2, "u_b", 20) }),
    );
  });

  it("journals observable changes and serves changesSince", () => {
    const replica = createReplica();
    ingest(
      replica,
      put({
        actionId: "a_1",
        updateId: "u_1",
        ms: 20,
        fields: { title: leaf("Hello", "u_1", 20) },
      }),
      1,
    );
    ingest(
      replica,
      patch({
        actionId: "a_2",
        updateId: "u_2",
        gsn: 5,
        ms: 10,
        fields: { title: leaf("Older", "u_2", 10) },
      }),
      2,
    );
    ingest(
      replica,
      patch({
        actionId: "a_3",
        updateId: "u_3",
        gsn: 6,
        ms: 30,
        fields: { title: leaf("Newer", "u_3", 30) },
      }),
      3,
    );
    expect(replica.revision).toBe(2);
    // The put brings the row into the set, arriving with its title; the losing
    // patch is a content change on the leaf it rewrites.
    expect(replica.changesSince(0)).toEqual([
      {
        revision: 1,
        id: "e_1",
        kind: "membership",
        deleted: false,
        membership: "entered",
        models: ["todo"],
        delta: moved({ existence: { added: ["todo/title"], removed: [] } }),
      },
      {
        revision: 2,
        id: "e_1",
        kind: "content",
        deleted: false,
        components: ["todo/title"],
        delta: noMovement,
      },
    ]);
    expect(replica.changesSince(1)).toEqual([
      {
        revision: 2,
        id: "e_1",
        kind: "content",
        deleted: false,
        components: ["todo/title"],
        delta: noMovement,
      },
    ]);
    expect(replica.changesSince(2)).toEqual([]);
  });

  it("journals the touched component and not its siblings", () => {
    const replica = createReplica();
    const status = leaf("open", "u_status", 10);
    ingest(
      replica,
      put({
        actionId: "a_1",
        updateId: "u_title",
        model: "note",
        ms: 10,
        fields: { title: leaf("First", "u_title", 10), status },
      }),
      1,
    );
    expect(replica.changesSince(0)).toEqual([
      {
        revision: 1,
        id: "e_1",
        kind: "membership",
        deleted: false,
        membership: "entered",
        models: ["note"],
        delta: moved({ existence: { added: ["note/title", "note/status"], removed: [] } }),
      },
    ]);

    ingest(
      replica,
      patch({
        actionId: "a_2",
        updateId: "u_2",
        model: "note",
        gsn: 2,
        ms: 20,
        fields: { title: leaf("Second", "u_2", 20) },
      }),
      2,
    );

    // The plan component's leaf is untouched, so only the title changes.
    expect(replica.changesSince(1)).toEqual([
      {
        revision: 2,
        id: "e_1",
        kind: "content",
        deleted: false,
        components: ["note/title"],
        delta: noMovement,
      },
    ]);
  });

  it("journals the component a drop detached", () => {
    const replica = createReplica();
    const title = leaf("Kept", "u_1", 10);
    ingest(
      replica,
      put({
        actionId: "a_1",
        updateId: "u_1",
        ms: 10,
        fields: { title, draft: leaf("d", "u_draft", 10) },
      }),
      1,
    );
    ingest(
      replica,
      drop({
        actionId: "a_2",
        updateId: "u_2",
        gsn: 2,
        ms: 20,
        fields: { draft: leaf("", "u_2", 20) },
      }),
      2,
    );

    expect(replica.get("e_1")?.data.fields.title).toBe(title);
    expect(replica.changesSince(1)).toEqual([
      {
        revision: 2,
        id: "e_1",
        kind: "content",
        deleted: false,
        components: ["todo/draft"],
        delta: moved({ existence: { added: [], removed: ["todo/draft"] } }),
      },
    ]);
  });

  it("journals a delete as the row leaving the set it was read from", () => {
    const replica = createReplica();
    ingest(
      replica,
      put({
        actionId: "a_1",
        updateId: "u_1",
        ms: 10,
        fields: { title: leaf("Hello", "u_1", 10), status: leaf("open", "u_status", 10) },
      }),
      1,
    );
    ingest(replica, remove({ actionId: "a_2", updateId: "u_2", gsn: 2, ms: 20 }), 2);

    expect(replica.changesSince(1)).toEqual([
      {
        revision: 2,
        id: "e_1",
        kind: "membership",
        deleted: true,
        membership: "left",
        models: ["todo"],
        delta: noMovement,
      },
    ]);
  });

  it("serves iterate an id whose model only the overlay knows", () => {
    const replica = createReplica();
    ingest(
      replica,
      put({
        actionId: "a_1",
        updateId: "u_1",
        entityId: "note_1",
        model: "note",
        ms: 10,
        fields: { title: leaf("Note", "u_1", 10) },
      }),
      1,
    );
    ingest(
      replica,
      put({
        actionId: "a_2",
        updateId: "u_2",
        entityId: "note_2",
        model: "note",
        ms: 10,
        fields: { title: leaf("Other", "u_2", 10) },
      }),
      2,
    );
    expect(replica.iterate("note").map((row) => row.id)).toEqual(["note_1", "note_2"]);

    // An optimistic create lands a row the base has never seen, so the base's
    // model index cannot answer for it: `iterate` must serve the overlay's row.
    replica.optimistic(
      create({
        actionId: "a_local",
        updateId: "u_local",
        entityId: "note_3",
        model: "note",
        ms: 20,
      }),
    );
    expect(replica.iterate("note").map((row) => row.id)).toEqual(["note_1", "note_2", "note_3"]);
    expect(replica.iterate("todo")).toEqual([]);
    expect(replica.get("note_3")?.model).toBe("note");

    replica.discard("a_local");
    expect(replica.iterate("note").map((row) => row.id)).toEqual(["note_1", "note_2"]);
    expect(replica.get("note_3")).toBeUndefined();
  });

  it("does not move an id out of the model its create named", () => {
    const replica = createReplica();
    ingest(
      replica,
      put({ actionId: "a_1", updateId: "u_1", ms: 10, fields: { title: leaf("Todo", "u_1", 10) } }),
      1,
    );
    // The wire refuses a component prefix that disagrees with the row's created
    // model. A replica that meets one anyway must not relabel the row, and must
    // not let the id answer under a second model.
    ingest(
      replica,
      patch({
        actionId: "a_2",
        updateId: "u_2",
        gsn: 2,
        model: "note",
        ms: 20,
        fields: { title: leaf("Note", "u_2", 20) },
      }),
      2,
    );
    expect(replica.get("e_1")?.model).toBe("todo");
    expect(replica.iterate("todo").map((row) => row.id)).toEqual(["e_1"]);
    expect(replica.iterate("note")).toEqual([]);
  });

  it("applies only the delta, so a re-delivered put cannot revert a newer patch", () => {
    const replica = createReplica();
    const base = put({
      actionId: "a_1",
      updateId: "u_1",
      ms: 10,
      fields: { title: leaf("Base", "u_1", 10) },
    });
    ingest(replica, base, 1);
    ingest(
      replica,
      patch({
        actionId: "a_2",
        updateId: "u_2",
        gsn: 2,
        ms: 20,
        fields: { title: leaf("Newer", "u_2", 20) },
      }),
      2,
    );
    expect(replica.ingest(base, [], 3)).toBe(2);
    expect(replica.get("e_1")?.data.fields.title).toEqual(leaf("Newer", "u_2", 20));
  });

  it("shares row objects across reads and returns a fresh array from iterate", () => {
    const replica = createReplica();
    ingest(
      replica,
      put({
        actionId: "a_1",
        updateId: "u_1",
        ms: 10,
        fields: { title: leaf("Hello", "u_1", 10) },
      }),
      1,
    );
    const first = replica.get("e_1");
    expect(replica.get("e_1")).toBe(first);
    const rows = replica.iterate("todo") as Entity[];
    expect(rows[0]).toBe(first);
    expect(replica.iterate("todo")).not.toBe(rows);
    rows.push(entity({ id: "e_intruder" }));
    expect(replica.iterate("todo")).toHaveLength(1);
  });
});

describe("replica: optimistic overlay", () => {
  it("shows an optimistic put before the echo and converges without a bump", () => {
    const replica = createReplica();
    const write = put({
      actionId: "a_1",
      updateId: "u_1",
      gsn: 7,
      ms: 20,
      fields: { title: leaf("Local", "u_1", 20) },
    });
    expect(replica.optimistic(write)).toBe(1);
    expect(replica.get("e_1")?.data.fields.title).toEqual(leaf("Local", "u_1", 20));
    const converged = replica.revision;
    expect(ingest(replica, write, 1)).toBe(converged);
    expect(replica.get("e_1")?.data.fields.title).toEqual(leaf("Local", "u_1", 20));
  });

  it("creates the row from an optimistic write with no base", () => {
    const replica = createReplica();
    expect(
      replica.optimistic(
        patch({
          actionId: "a_1",
          updateId: "u_1",
          ms: 20,
          fields: { title: leaf("Ghost", "u_1", 20) },
        }),
      ),
    ).toBe(1);
    expect(replica.get("e_1")?.data.fields.title).toEqual(leaf("Ghost", "u_1", 20));
    expect(replica.iterate("todo").map((row) => row.id)).toEqual(["e_1"]);
  });

  it("reverts the composed view when an optimistic action is discarded", () => {
    const replica = createReplica();
    ingest(
      replica,
      put({
        actionId: "a_put",
        updateId: "u_put",
        ms: 10,
        fields: { title: leaf("Base", "u_put", 10) },
      }),
      1,
    );
    const base = replica.revision;
    expect(
      replica.optimistic(
        patch({
          actionId: "a_local",
          updateId: "u_local",
          ms: 20,
          fields: { title: leaf("Local", "u_local", 20) },
        }),
      ),
    ).toBe(base + 1);
    expect(replica.get("e_1")?.data.fields.title).toEqual(leaf("Local", "u_local", 20));
    expect(replica.discard("a_local")).toBe(base + 2);
    expect(replica.get("e_1")?.data.fields.title).toEqual(leaf("Base", "u_put", 10));
  });

  it("recomposes an overlaid id when an unrelated durable action lands", () => {
    const replica = createReplica();
    ingest(
      replica,
      put({
        actionId: "a_put",
        updateId: "u_put",
        ms: 10,
        fields: { title: leaf("Base", "u_put", 10), note: leaf("n", "u_n", 10) },
      }),
      1,
    );
    replica.optimistic(
      patch({
        actionId: "a_local",
        updateId: "u_local",
        ms: 30,
        fields: { title: leaf("Local", "u_local", 30) },
      }),
    );
    ingest(
      replica,
      patch({
        actionId: "a_peer",
        updateId: "u_peer",
        gsn: 2,
        ms: 20,
        fields: { note: leaf("peer", "u_peer", 20) },
      }),
      2,
    );
    expect(replica.get("e_1")?.data.fields.title).toEqual(leaf("Local", "u_local", 30));
    expect(replica.get("e_1")?.data.fields.note).toEqual(leaf("peer", "u_peer", 20));
  });
});

describe("replica: orphan reconciliation (#475)", () => {
  it("creates the row from a component write that arrives before its base", () => {
    const replica = createReplica();
    ingest(
      replica,
      patch({
        actionId: "a_patch",
        updateId: "u_patch",
        gsn: 5,
        ms: 50,
        fields: { title: leaf("Patched", "u_patch", 50) },
      }),
      1,
    );
    expect(replica.get("e_1")?.data.fields.title).toEqual(leaf("Patched", "u_patch", 50));
    ingest(
      replica,
      put({
        actionId: "a_put",
        updateId: "u_put",
        gsn: 3,
        ms: 30,
        fields: { title: leaf("Base", "u_put", 30) },
      }),
      2,
    );
    // The newer leaf keeps the position: a late backfill is the leaf-level
    // LWW compare, not a clobber.
    expect(replica.get("e_1")?.data.fields.title).toEqual(leaf("Patched", "u_patch", 50));
    expect(replica.get("e_1")?.last_gsn).toBe(5);
  });

  it("supersedes an orphan whose gsn does not exceed the put's", () => {
    const replica = createReplica();
    ingest(
      replica,
      patch({
        actionId: "a_patch",
        updateId: "u_patch",
        gsn: 2,
        ms: 20,
        fields: { title: leaf("Patched", "u_patch", 20) },
      }),
      1,
    );
    ingest(
      replica,
      put({
        actionId: "a_put",
        updateId: "u_put",
        gsn: 5,
        ms: 30,
        fields: { title: leaf("Base", "u_put", 30) },
      }),
      2,
    );
    expect(replica.get("e_1")?.data.fields.title).toEqual(leaf("Base", "u_put", 30));
  });

  it("does not retain a drop for a row it has never held", () => {
    const replica = createReplica();
    ingest(
      replica,
      put({
        actionId: "a_put",
        updateId: "u_put",
        ms: 10,
        fields: { title: leaf("Base", "u_put", 10) },
      }),
      1,
    );
    ingest(
      replica,
      drop({
        actionId: "a_drop",
        updateId: "u_drop",
        entityId: "e_orphan",
        gsn: 5,
        ms: 50,
        fields: { title: leaf("Dropped", "u_drop", 50) },
      }),
      2,
    );
    expect(replica.get("e_orphan")).toBeUndefined();
    expect(replica.toRecord().position).toBe(2);
    const clean = createReplica();
    ingest(
      clean,
      put({
        actionId: "a_put",
        updateId: "u_put",
        ms: 10,
        fields: { title: leaf("Base", "u_put", 10) },
      }),
      4,
    );
    expect(clean.toRecord().position).toBe(4);
  });
});

describe("replica: load and toRecord", () => {
  it("loads a record and applies the tail to match an incremental apply", () => {
    const incremental = createReplica();
    ingest(
      incremental,
      put({ actionId: "a_1", updateId: "u_1", ms: 10, fields: { title: leaf("Base", "u_1", 10) } }),
      1,
    );
    ingest(
      incremental,
      patch({
        actionId: "a_2",
        updateId: "u_2",
        gsn: 2,
        ms: 20,
        fields: { title: leaf("Mid", "u_2", 20) },
      }),
      2,
    );
    const record = incremental.toRecord();
    expect(record.format).toBe(REPLICA_RECORD_FORMAT);

    const hydrated = createReplica();
    expect(hydrated.load(record)).toBe(record.revision);
    expect(hydrated.get("e_1")).toEqual(incremental.get("e_1"));

    ingest(
      hydrated,
      patch({
        actionId: "a_3",
        updateId: "u_3",
        gsn: 3,
        ms: 30,
        fields: { title: leaf("Tail", "u_3", 30) },
      }),
      3,
    );
    ingest(
      incremental,
      patch({
        actionId: "a_3",
        updateId: "u_3",
        gsn: 3,
        ms: 30,
        fields: { title: leaf("Tail", "u_3", 30) },
      }),
      3,
    );
    expect(hydrated.get("e_1")).toEqual(incremental.get("e_1"));
    expect(hydrated.iterate("todo")).toEqual(incremental.iterate("todo"));
    expect(hydrated.revision).toBe(incremental.revision);
  });

  it("persists and reloads a gsn-0 backfill row", () => {
    const replica = createReplica();
    ingest(
      replica,
      put({
        actionId: "a_bf",
        updateId: "u_bf",
        gsn: 0,
        ms: 10,
        fields: { title: leaf("Fetched", "u_bf", 10) },
      }),
      1,
    );
    const record = replica.toRecord();
    expect(record.position).toBe(1);

    const hydrated = createReplica();
    hydrated.load(record);
    expect(hydrated.get("e_1")?.data.fields.title).toEqual(leaf("Fetched", "u_bf", 10));
    expect(hydrated.get("e_1")?.last_gsn).toBe(0);
  });

  it("ignores an invalid record and leaves the replica untouched", () => {
    const replica = createReplica();
    ingest(
      replica,
      put({ actionId: "a_1", updateId: "u_1", ms: 10, fields: { title: leaf("Base", "u_1", 10) } }),
      1,
    );
    const before = replica.get("e_1");
    const revision = replica.revision;
    expect(replica.load({ format: 99 } as unknown as ReplicaRecord)).toBe(revision);
    expect(replica.get("e_1")).toBe(before);
    expect(replica.iterate("todo")).toHaveLength(1);
  });
});

/**
 * #977's acceptance fixture, one log every test below replays: a map-shaped
 * body (removable by shape), an `ebb/link` edge, an `ebb/membership` row, and a
 * tombstone. The log is delivered in gsn order, so applying it is a plain
 * replay.
 */
const snapshotLog = (): readonly Action[] => [
  put({
    actionId: "a_doc",
    updateId: "u_doc",
    entityId: "doc_1",
    model: "document",
    gsn: 1,
    ms: 10,
    fields: {
      title: leaf("Doc", "u_doc_title", 10),
      body: map({ intro: leaf("a long body", "u_doc_body", 10) }),
    },
  }),
  relationship("a_link", "src_1", "tgt_1", 2, 20),
  membership("a_member", "m_1", "grp_1", "e_1", 3, 30),
  put({
    actionId: "a_gone",
    updateId: "u_gone",
    entityId: "e_gone",
    gsn: 4,
    ms: 40,
    fields: { title: leaf("Gone", "u_gone", 40) },
  }),
  remove({ actionId: "a_remove", updateId: "u_remove", entityId: "e_gone", gsn: 5, ms: 50 }),
];

/** Apply `log` to `replica`, each Action at its index plus one. */
const replay = (replica: Replica, log: readonly Action[]): void => {
  log.forEach((write, index) => ingest(replica, write, index + 1));
};

/**
 * Every answer a reader can take, compared whole. `doc_1`'s body is removable
 * by shape, so a replica reads it from the row store before answering: the row
 * store is the same for the oracle and the cold start, which is the point —
 * only the index has to match.
 */
const observable = async (replica: Replica, models: readonly string[]) => {
  await replica.read("doc_1", ["document/body"]);
  return {
    revision: replica.revision,
    // The row list the replica would persist, which is #977's unit.
    rowList: replica.toRecord().entries,
    rows: {
      doc: replica.get("doc_1"),
      page: replica.get("src_1"),
      member: replica.get("m_1"),
      gone: replica.get("e_gone"),
    },
    iterate: models.map((model) => replica.iterate(model)),
    components: ["document/title", "document/body", "ebb/link", "ebb/membership"].map((component) =>
      replica.components(component),
    ),
    relationships: [
      replica.relationships({ as: "author", type: "wrote", targetId: "tgt_1" }),
      replica.relationships({ as: "author", type: "wrote", sourceId: "src_1" }),
    ],
    memberships: [
      replica.memberships({ groupId: "grp_1" }),
      replica.memberships({ entityId: "e_1" }),
    ],
    membershipRows: replica.membershipRows(),
  };
};

/** The row store's copy of `doc_1`, which is what a body read answers from. */
const storedDoc = (): Entity =>
  entity({
    id: "doc_1",
    model: "document",
    data: {
      fields: {
        title: leaf("Doc", "u_doc_title", 10),
        body: map({ intro: leaf("a long body", "u_doc_body", 10) }),
      },
    },
    created_hlc: makeHlc(10),
    updated_hlc: makeHlc(10),
    last_gsn: 1,
  });

describe("replica: the row-list snapshot (#977)", () => {
  const models = ["document", "page", "ebb", "todo"];
  const open = (): Replica => createReplica({ readComponent: async () => storedDoc() });

  it("answers after a cold start exactly what a full replay answers", async () => {
    const replica = open();
    replay(replica, snapshotLog());
    const record = replica.toRecord();

    // The cold start: install the record alone, with no log replay at all.
    const hydrated = open();
    hydrated.load(record);
    expect(hydrated.toRecord().entries).toEqual(record.entries);

    // A fresh replica from position 0, replaying the whole log, is the oracle.
    const fromZero = open();
    replay(fromZero, snapshotLog());
    expect(await observable(hydrated, models)).toEqual(await observable(fromZero, models));
  });

  it("applies the tail past the snapshot into the same view as the full replay", async () => {
    const full = open();
    replay(full, snapshotLog());
    // The snapshot is taken partway through the log, then the tail is applied
    // into the incremental replica and the hydrated one alike.
    const head = open();
    const log = snapshotLog();
    const tailAt = 2;
    replay(head, log.slice(0, tailAt));
    const record = head.toRecord();
    replay(head, log.slice(tailAt));

    const hydrated = open();
    hydrated.load(record);
    log.slice(tailAt).forEach((write, index) => ingest(hydrated, write, tailAt + index + 1));

    const fromZero = open();
    replay(fromZero, log);
    expect(await observable(hydrated, models)).toEqual(await observable(head, models));
    expect(await observable(hydrated, models)).toEqual(await observable(fromZero, models));
  });

  it("names a body's component without carrying its value", () => {
    const replica = createReplica();
    replay(replica, snapshotLog());
    const record = replica.toRecord();

    const doc = record.entries.find((entry) => entry.id === "doc_1");
    // The row carries the body: its component is in the entry and its value is
    // not. A body is a removable map by ADR 0007, so the row store has it and a
    // snapshot that persisted it would be the full-row record again.
    expect(doc?.components).toEqual(["document/title", "document/body"]);
    expect(doc?.fields).toEqual({ title: leaf("Doc", "u_doc_title", 10) });
    expect(JSON.stringify(record)).not.toContain("a long body");
  });

  it("keeps a carried component whose value is not resident on the row", () => {
    const replica = createReplica();
    replay(replica, snapshotLog());
    const hydrated = createReplica();
    hydrated.load(replica.toRecord());

    // Existence is the entry's fact, not the value's: the row still carries
    // `document/body` and the index still lists it (ADR 0007 decision 7).
    expect(hydrated.components("document/body")).toEqual(["doc_1"]);
    expect(hydrated.get("doc_1")?.data.fields.body).toBeUndefined();
    expect(hydrated.get("doc_1")?.data.fields.title).toEqual(leaf("Doc", "u_doc_title", 10));
  });

  it("keeps the version a component was materialized at, and the record's stamps", () => {
    const replica = createReplica({ versions: { declared: () => 3 } });
    ingest(
      replica,
      put({ actionId: "a_1", updateId: "u_1", ms: 10, fields: { title: leaf("Doc", "u_1", 10) } }),
      1,
    );
    const record = replica.toRecord();
    expect(record.entries[0]?.versions).toEqual({ "todo/title": 3 });

    const hydrated = createReplica();
    hydrated.load(record);
    expect(hydrated.componentVersion("e_1", "todo/title")).toBe(3);
  });

  it("persists a row's durable base, never its unconfirmed optimistic writes", () => {
    const replica = createReplica();
    ingest(
      replica,
      put({ actionId: "a_1", updateId: "u_1", ms: 10, fields: { title: leaf("Base", "u_1", 10) } }),
      1,
    );
    replica.optimistic(
      patch({
        actionId: "a_local",
        updateId: "u_local",
        gsn: 1,
        ms: 20,
        fields: { title: leaf("Local", "u_local", 20) },
      }),
    );
    expect(replica.get("e_1")?.data.fields.title).toEqual(leaf("Local", "u_local", 20));

    // An unconfirmed write is the overlay's, not the base's: the record carries
    // the durable value, so a reload cannot confirm what the server never saw.
    expect(replica.toRecord().entries[0]?.fields.title).toEqual(leaf("Base", "u_1", 10));
  });

  it("stamps a carried component the record left unstamped at its declared version", () => {
    const entry = {
      ...entryOf(entity({ model: "note" })),
      components: ["note/title"],
      versions: {},
    };
    const replica = createReplica({ versions: { declared: () => 4 } });
    replica.load({ format: REPLICA_RECORD_FORMAT, position: 0, revision: 1, entries: [entry] });

    expect(replica.componentVersion("e_1", "note/title")).toBe(4);
  });
});

describe("replica: residency is the row's, not a declaration (#943)", () => {
  it("keeps a create's row with no component and journals it entering its model", () => {
    const replica = createReplica();
    // The row's existence is not a component value: a zero-component row is
    // the whole row, and it enters its model's set.
    ingest(
      replica,
      create({ actionId: "a_create", updateId: "u_create", entityId: "e_cold", model: "cold" }),
      1,
    );

    expect(replica.get("e_cold")).toMatchObject({
      id: "e_cold",
      model: "cold",
      data: { fields: {} },
      exists: true,
    });
    expect(replica.changesSince(0)).toEqual([
      {
        revision: 1,
        id: "e_cold",
        kind: "membership",
        deleted: false,
        membership: "entered",
        models: ["cold"],
        delta: noMovement,
      },
    ]);
  });

  it("keeps a row whose last component is dropped, journaling the value change", () => {
    const replica = createReplica();
    ingest(
      replica,
      put({
        actionId: "a_1",
        updateId: "u_1",
        entityId: "e_cold",
        model: "cold",
        ms: 10,
        fields: { keep: leaf("Kept", "u_keep", 10), body: leaf("Body", "u_body", 10) },
      }),
      1,
    );
    expect(replica.revision).toBe(1);
    expect(replica.components("cold/body")).toEqual(["e_cold"]);

    ingest(
      replica,
      drop({
        actionId: "a_2",
        updateId: "u_2",
        entityId: "e_cold",
        model: "cold",
        gsn: 2,
        ms: 20,
        fields: { keep: leaf(null, "u_keep", 20), body: leaf(null, "u_body", 20) },
      }),
      2,
    );

    // Row existence is independent of how many components a row carries: only
    // a delete removes the row.
    expect(replica.get("e_cold")?.data.fields).toEqual({});
    expect(replica.components("cold/body")).toEqual([]);
    expect(replica.iterate("cold")).toHaveLength(1);
    expect(replica.changesSince(1)).toEqual([
      {
        revision: 2,
        id: "e_cold",
        kind: "content",
        deleted: false,
        components: ["cold/keep", "cold/body"],
        delta: moved({ existence: { added: [], removed: ["cold/keep", "cold/body"] } }),
      },
    ]);
  });
});

describe("replica: a write keeps the carried set it did not name (#973)", () => {
  const titleWrite = (): Action =>
    patch({
      actionId: "a_title",
      updateId: "u_title",
      entityId: "doc_1",
      model: "document",
      gsn: 4,
      ms: 40,
      fields: { title: leaf("Edited", "u_title", 40) },
    });

  /**
   * `doc_1` carries a title from the log and a body only the row store has, so
   * the body's value is the store's: a read installs it and a grace period
   * takes it away, leaving the component carried with no value in memory.
   */
  const afterExpiry = async (options: ReplicaOptions = {}): Promise<Replica> => {
    const replica = createReplica({
      residencyTtlMs: 1_000,
      readComponent: async () => storedDoc(),
      ...options,
    });
    replay(replica, [
      put({
        actionId: "a_doc",
        updateId: "u_doc",
        entityId: "doc_1",
        model: "document",
        gsn: 1,
        ms: 10,
        fields: { title: leaf("Doc", "u_doc_title", 10) },
      }),
      relationship("a_link", "src_1", "tgt_1", 2, 20),
      membership("a_member", "m_1", "grp_1", "e_1", 3, 30),
    ]);
    await replica.read("doc_1", ["document/body"]);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(replica.isComponentResident("doc_1", "document/body")).toBe(false);
    expect(replica.components("document/body")).toEqual(["doc_1"]);
    return replica;
  };

  /** The adjacency and membership a write to `doc_1` must leave alone. */
  const surroundings = (replica: Replica) => ({
    relationships: [
      replica.relationships({ as: "author", type: "wrote", targetId: "tgt_1" }),
      replica.relationships({ as: "author", type: "wrote", sourceId: "src_1" }),
    ],
    memberships: [
      replica.memberships({ groupId: "grp_1" }),
      replica.memberships({ entityId: "e_1" }),
    ],
    membershipRows: replica.membershipRows(),
  });

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps a component the write does not name", async () => {
    const replica = await afterExpiry();
    const before = surroundings(replica);
    const revision = replica.revision;

    expect(ingest(replica, titleWrite(), 4)).toBe(revision + 1);

    // Existence is the entry's fact: a write to one component cannot answer for
    // another whose value merely left memory (ADR 0007 decision 7).
    expect(replica.components("document/title")).toEqual(["doc_1"]);
    expect(replica.components("document/body")).toEqual(["doc_1"]);
    expect(replica.get("doc_1")?.data.fields.title).toEqual(leaf("Edited", "u_title", 40));
    expect(replica.isComponentResident("doc_1", "document/body")).toBe(false);

    expect(surroundings(replica)).toEqual(before);

    const changes = replica.changesSince(revision);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({
      revision: revision + 1,
      id: "doc_1",
      kind: "content",
      deleted: false,
      components: ["document/title"],
    });
    expect(changes[0]?.delta.existence).toEqual({ added: [], removed: [] });
  });

  it("keeps a component through an optimistic write and its discard", async () => {
    const replica = await afterExpiry();
    const action = titleWrite();

    replica.optimistic(action);

    expect(replica.get("doc_1")?.data.fields.title).toEqual(leaf("Edited", "u_title", 40));
    expect(replica.components("document/title")).toEqual(["doc_1"]);
    expect(replica.components("document/body")).toEqual(["doc_1"]);
    // The record persists the durable base, which carries the body even while
    // no value for it is in memory.
    expect(replica.toRecord().entries.find((entry) => entry.id === "doc_1")?.components).toEqual([
      "document/title",
      "document/body",
    ]);

    replica.discard(action.id);

    // The optimistic write was never the base's, so discarding it restores the
    // base's carried set rather than the overlay's own.
    expect(replica.components("document/body")).toEqual(["doc_1"]);
    expect(replica.components("document/title")).toEqual(["doc_1"]);
    expect(replica.get("doc_1")?.data.fields.title).toEqual(leaf("Doc", "u_doc_title", 10));
  });

  it("removes the component a drop names, resident or not", async () => {
    const replica = await afterExpiry();
    const revision = replica.revision;

    ingest(
      replica,
      drop({
        actionId: "a_drop",
        updateId: "u_drop",
        entityId: "doc_1",
        model: "document",
        gsn: 4,
        ms: 40,
        fields: { body: leaf(null, "u_drop", 40) },
      }),
      4,
    );

    // A drop is the one write that takes a member out of the carried set, and
    // its version stamp goes with it.
    expect(replica.components("document/body")).toEqual([]);
    expect(replica.componentVersion("doc_1", "document/body")).toBeUndefined();
    expect(replica.components("document/title")).toEqual(["doc_1"]);
    expect(replica.changesSince(revision)).toEqual([
      {
        revision: revision + 1,
        id: "doc_1",
        kind: "content",
        deleted: false,
        components: ["document/body"],
        delta: moved({ existence: { added: [], removed: ["document/body"] } }),
      },
    ]);

    for (const expired of [false, true]) {
      const deleted = createReplica({ residencyTtlMs: 1_000 });
      replay(deleted, [
        put({
          actionId: "a_doc_tomb",
          updateId: "u_doc_tomb",
          entityId: "doc_1",
          model: "document",
          gsn: 1,
          ms: 10,
          fields: {
            title: leaf("Doc", "u_title", 10),
            body: map({ intro: leaf("body", "u_body", 10) }),
          },
        }),
        remove({
          actionId: "a_remove_tomb",
          updateId: "u_remove_tomb",
          entityId: "doc_1",
          gsn: 2,
          ms: 20,
        }),
      ]);
      if (expired) await vi.advanceTimersByTimeAsync(1_000);
      const tombRevision = deleted.revision;
      expect(deleted.get("doc_1")?.deleted_hlc).toBe(makeHlc(20));
      expect(deleted.isComponentResident("doc_1", "document/body")).toBe(!expired);

      ingest(
        deleted,
        drop({
          actionId: "a_drop_tomb",
          updateId: "u_drop_tomb",
          entityId: "doc_1",
          model: "document",
          gsn: 3,
          ms: 30,
          fields: { body: leaf(null, "u_drop_tomb", 30) },
        }),
        3,
      );

      expect(deleted.get("doc_1")?.exists).toBe(true);
      expect(deleted.get("doc_1")?.deleted_hlc).toBe(makeHlc(20));
      expect(deleted.components("document/body")).toEqual([]);
      expect(deleted.componentVersion("doc_1", "document/body")).toBeUndefined();
      expect(deleted.components("document/title")).toEqual(["doc_1"]);
      expect(deleted.stats().residency.resident).toBe(0);
      expect(deleted.stats().residency.byComponent["document/body"]).toBeUndefined();
      expect(deleted.changesSince(tombRevision)).toEqual([
        {
          revision: tombRevision + 1,
          id: "doc_1",
          kind: "content",
          deleted: true,
          components: ["document/body"],
          delta: moved({ existence: { added: [], removed: ["document/body"] } }),
        },
      ]);
    }
  });

  it("tombstones the row and keeps its carried set", async () => {
    const replica = await afterExpiry();
    const revision = replica.revision;

    ingest(
      replica,
      remove({ actionId: "a_remove", updateId: "u_remove", entityId: "doc_1", gsn: 4, ms: 40 }),
      4,
    );

    expect(replica.get("doc_1")?.deleted_hlc).toBe(makeHlc(40));
    expect(replica.components("document/body")).toEqual(["doc_1"]);
    expect(replica.components("document/title")).toEqual(["doc_1"]);
    expect(replica.changesSince(revision)[0]?.delta.existence).toEqual({
      added: [],
      removed: [],
    });
  });

  it("keeps a non-resident component's version stamp across a sibling write", async () => {
    let declared = 4;
    const replica = await afterExpiry({ versions: { declared: () => declared } });
    expect(replica.componentVersion("doc_1", "document/body")).toBe(4);

    // The declaration moves, so the next write's stamp must not be the answer
    // for a component it never wrote.
    declared = 7;
    ingest(replica, titleWrite(), 4);

    expect(replica.componentVersion("doc_1", "document/title")).toBe(7);
    expect(replica.componentVersion("doc_1", "document/body")).toBe(4);
    expect(replica.toRecord().entries.find((entry) => entry.id === "doc_1")?.versions).toEqual({
      "document/title": 7,
      "document/body": 4,
    });
  });
});

describe("replica: deleted and placeholder rows follow ordinary residency (#979)", () => {
  const storedDocument = (id: string): Entity =>
    entity({
      id,
      model: "document",
      data: { fields: { body: map({ intro: leaf(`body ${id}`, `u_${id}_body`, 10) }) } },
      last_gsn: 1,
    });

  const putDocument = (
    actionId: string,
    entityId: string,
    gsn: number,
    ms: number,
    fields: Record<string, FieldValue>,
  ): Action =>
    put({ actionId, updateId: `u_${actionId}`, entityId, model: "document", gsn, ms, fields });

  const deleteRow = (actionId: string, entityId: string, gsn: number, ms: number): Action =>
    remove({ actionId, updateId: `u_${actionId}`, entityId, gsn, ms });

  const linkWrite = (
    actionId: string,
    entityId: string,
    targetId: string,
    gsn: number,
    ms: number,
  ): Action => ({
    id: actionId,
    actor_id: "user_1",
    hlc: makeHlc(ms),
    gsn,
    updates: [
      {
        id: `u_${actionId}`,
        subject_id: entityId,
        component: ebbComponent("link"),
        method: "merge",
        data: map({
          author: map({ wrote: map({ [targetId]: leaf(true, `u_${actionId}`, ms) }) }),
        }),
      },
    ],
  });

  const body = (text = "body"): FieldValue => map({ intro: leaf(text, "u_body", 10) });

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** A deleted document and membership row whose removable body has left memory. */
  const tombstoneFixture = async () => {
    const reads: string[] = [];
    const replica = createReplica({
      residencyTtlMs: 1_000,
      readComponent: async (id) => {
        reads.push(id);
        return storedDocument(id);
      },
    });
    replay(replica, [
      putDocument("a_doc", "doc_1", 1, 10, {
        title: leaf("Doc", "u_doc_title", 10),
        body: map({ intro: leaf("body", "u_doc_body", 10) }),
      }),
      linkWrite("a_link", "doc_1", "tgt_1", 2, 20),
      membership("a_member", "m_1", "grp_1", "e_1", 3, 30),
      deleteRow("a_remove_doc", "doc_1", 4, 40),
      deleteRow("a_remove_member", "m_1", 5, 50),
    ]);
    await vi.advanceTimersByTimeAsync(1_000);
    return { replica, reads };
  };

  it("keeps a tombstone's entry while its removable body leaves", async () => {
    const replica = createReplica({ residencyTtlMs: 1_000 });
    ingest(
      replica,
      putDocument("a_doc", "doc_1", 1, 10, {
        title: leaf("Doc", "u_doc_title", 10),
        body: map({ intro: leaf("body", "u_doc_body", 10) }),
      }),
      1,
    );
    expect(replica.isComponentResident("doc_1", "document/body")).toBe(true);
    expect(replica.stats().residency).toMatchObject({ held: 0, inGrace: 1, resident: 1 });

    // Delete partway through grace: the delete is not a residency event, so the
    // grace period keeps its original start rather than re-arming.
    await vi.advanceTimersByTimeAsync(400);
    ingest(replica, deleteRow("a_remove", "doc_1", 2, 20), 2);
    const entries = replica.toRecord().entries;
    const revision = replica.revision;
    expect(replica.get("doc_1")?.deleted_hlc).toBe(makeHlc(20));
    expect(replica.components("document/body")).toEqual(["doc_1"]);
    expect(replica.stats().residency).toMatchObject({ held: 0, inGrace: 1, resident: 1 });

    await vi.advanceTimersByTimeAsync(599);

    expect(replica.isComponentResident("doc_1", "document/body")).toBe(true);
    expect(replica.toRecord().entries).toEqual(entries);
    expect(replica.revision).toBe(revision);

    await vi.advanceTimersByTimeAsync(1);

    expect(replica.isComponentResident("doc_1", "document/body")).toBe(false);
    expect(replica.components("document/title")).toEqual(["doc_1"]);
    expect(replica.components("document/body")).toEqual(["doc_1"]);
    expect(replica.iterate("document").map((row) => row.id)).toEqual(["doc_1"]);
    expect(replica.iterate("document")[0]?.deleted_hlc).toBe(makeHlc(20));
    expect(replica.toRecord().entries).toEqual(entries);
    expect(replica.revision).toBe(revision);
    expect(replica.changesSince(revision)).toEqual([]);
  });

  it("restores a resurrected row's indexed facts from fields without a read", async () => {
    const { replica, reads } = await tombstoneFixture();

    ingest(
      replica,
      patch({
        actionId: "a_title",
        updateId: "u_title",
        entityId: "doc_1",
        model: "document",
        gsn: 6,
        ms: 60,
        fields: { title: leaf("Edited", "u_title", 60) },
      }),
      6,
    );

    expect(replica.get("doc_1")?.deleted_hlc).toBeNull();
    expect(replica.get("doc_1")?.data.fields.title).toEqual(leaf("Edited", "u_title", 60));
    expect(replica.relationships({ as: "author", type: "wrote", sourceId: "doc_1" })).toEqual([
      "tgt_1",
    ]);
    expect(replica.isComponentResident("doc_1", "document/body")).toBe(false);
    expect(replica.components("document/body")).toEqual(["doc_1"]);
    expect(reads).toEqual([]);

    // Membership is the same re-derivation from `fields` for an `ebb` row.
    ingest(
      replica,
      patch({
        actionId: "a_member_back",
        updateId: "u_member_back",
        entityId: "m_1",
        model: "ebb",
        gsn: 7,
        ms: 70,
        fields: {
          membership: leaf({ entity_id: "e_1", group_id: "grp_1" }, "u_member_back", 70),
        },
      }),
      7,
    );
    expect(replica.memberships({ groupId: "grp_1" })).toEqual(["e_1"]);
    expect(replica.membershipRows()).toEqual([
      { membershipId: "m_1", groupId: "grp_1", entityId: "e_1" },
    ]);
    expect(reads).toEqual([]);

    await replica.read("doc_1", ["document/body"]);

    expect(reads).toEqual(["doc_1"]);
    expect(replica.isComponentResident("doc_1", "document/body")).toBe(true);
    expect(replica.get("doc_1")?.data.fields.body).toEqual(
      map({ intro: leaf("body doc_1", "u_doc_1_body", 10) }),
    );
  });

  it("does not move an already-absent value when the row is deleted", () => {
    const reads: string[] = [];
    const replica = createReplica({
      residencyTtlMs: 1_000,
      readComponent: async (id) => {
        reads.push(id);
        return null;
      },
    });
    const baseline = entity({
      id: "doc_1",
      model: "document",
      data: { fields: { body: map({ intro: leaf("body", "u_body", 10) }) } },
      last_gsn: 5,
    });
    replica.load(recordOf([baseline], { revision: 1 }));
    const before = replica.toRecord().entries[0]!;
    const residencyBefore = replica.stats().residency;
    expect(before.components).toEqual(["document/body"]);
    expect(before.fields).toEqual({});
    expect(replica.isComponentResident("doc_1", "document/body")).toBe(false);

    ingest(replica, deleteRow("a_remove", "doc_1", 6, 60), 1);
    const after = replica.toRecord().entries[0]!;

    expect(reads).toEqual([]);
    expect(replica.stats().residency).toEqual(residencyBefore);
    expect(after).toEqual({
      ...before,
      deleted: true,
      deletedHlc: makeHlc(60),
      updatedHlc: makeHlc(60),
      lastGsn: 6,
    });
  });

  it("keeps a held value through a delete and starts grace on release", async () => {
    const reads: string[] = [];
    const replica = createReplica({
      residencyTtlMs: 1_000,
      readComponent: async (id) => {
        reads.push(id);
        return storedDocument(id);
      },
    });
    ingest(replica, putDocument("a_doc", "doc_1", 1, 10, { body: body() }), 1);
    const release = await replica.hold("doc_1", ["document/body"]);
    expect(reads).toEqual([]);
    expect(replica.stats().residency).toMatchObject({ held: 1, inGrace: 0, resident: 1 });

    ingest(replica, deleteRow("a_remove", "doc_1", 2, 20), 2);
    const revision = replica.revision;
    expect(replica.get("doc_1")?.deleted_hlc).toBe(makeHlc(20));
    expect(replica.isComponentResident("doc_1", "document/body")).toBe(true);
    expect(replica.stats().residency).toMatchObject({ held: 1, inGrace: 0, resident: 1 });

    release();
    expect(replica.stats().residency).toMatchObject({ held: 0, inGrace: 1, resident: 1 });
    expect(replica.isComponentResident("doc_1", "document/body")).toBe(true);

    await vi.advanceTimersByTimeAsync(1_000);

    expect(replica.isComponentResident("doc_1", "document/body")).toBe(false);
    expect(replica.components("document/body")).toEqual(["doc_1"]);
    expect(replica.stats().residency.resident).toBe(0);
    expect(replica.revision).toBe(revision);
    expect(reads).toEqual([]);
  });

  it("follows holds and grace on a placeholder until its create adopts it", async () => {
    const reads: string[] = [];
    const replica = createReplica({
      residencyTtlMs: 1_000,
      readComponent: async (id) => {
        reads.push(id);
        return storedDocument(id);
      },
    });
    const patchBody = patch({
      actionId: "a_patch",
      updateId: "u_patch",
      entityId: "doc_1",
      model: "document",
      gsn: 1,
      ms: 10,
      fields: { body: map({ intro: leaf("draft", "u_patch_body", 10) }) },
    });
    const createDocument = create({
      actionId: "a_create",
      updateId: "u_create",
      entityId: "doc_1",
      model: "document",
      gsn: 2,
      ms: 20,
    });

    ingest(replica, patchBody, 1);
    expect(replica.get("doc_1")?.exists).toBe(false);
    expect(replica.iterate("document").map((row) => row.id)).toEqual(["doc_1"]);
    expect(replica.components("document/body")).toEqual(["doc_1"]);
    expect(replica.isComponentResident("doc_1", "document/body")).toBe(true);
    expect(replica.stats().residency).toMatchObject({ held: 0, inGrace: 1, resident: 1 });

    await vi.advanceTimersByTimeAsync(1_000);
    expect(replica.isComponentResident("doc_1", "document/body")).toBe(false);
    expect(replica.components("document/body")).toEqual(["doc_1"]);
    expect(replica.get("doc_1")?.exists).toBe(false);
    expect(replica.iterate("document").map((row) => row.id)).toEqual(["doc_1"]);

    ingest(replica, createDocument, 2);
    expect(replica.get("doc_1")?.exists).toBe(true);
    expect(replica.isComponentResident("doc_1", "document/body")).toBe(false);
    expect(replica.components("document/body")).toEqual(["doc_1"]);

    await replica.read("doc_1", ["document/body"]);
    expect(reads).toEqual(["doc_1"]);
    expect(replica.isComponentResident("doc_1", "document/body")).toBe(true);

    const resident = createReplica({
      residencyTtlMs: 0,
      readComponent: async (id) => storedDocument(id),
    });
    ingest(resident, patchBody, 1);
    ingest(resident, createDocument, 2);
    expect(replica.toRecord().entries).toEqual(resident.toRecord().entries);
  });

  it("keeps the row-list snapshot entry independent of whether a body is resident", async () => {
    const log = [
      putDocument("a_live", "live_1", 1, 10, {
        title: leaf("Live", "u_live_title", 10),
        body: map({ intro: leaf("live body", "u_live_body", 10) }),
      }),
      patch({
        actionId: "a_placeholder",
        updateId: "u_placeholder",
        entityId: "placeholder_1",
        model: "document",
        gsn: 2,
        ms: 20,
        fields: { body: map({ intro: leaf("placeholder body", "u_placeholder_body", 20) }) },
      }),
      putDocument("a_tombstone", "tombstone_1", 3, 30, {
        title: leaf("Tombstone", "u_tomb_title", 30),
        body: map({ intro: leaf("tombstone body", "u_tomb_body", 30) }),
      }),
      deleteRow("a_remove", "tombstone_1", 4, 40),
    ];
    const resident = createReplica({ residencyTtlMs: 0 });
    replay(resident, log);
    const cold = createReplica({ residencyTtlMs: 1_000 });
    replay(cold, log);

    await vi.advanceTimersByTimeAsync(1_000);

    for (const id of ["live_1", "placeholder_1", "tombstone_1"]) {
      expect(resident.isComponentResident(id, "document/body")).toBe(true);
      expect(cold.isComponentResident(id, "document/body")).toBe(false);
      expect(cold.components("document/body")).toContain(id);
    }
    expect(cold.toRecord().entries).toHaveLength(3);
    expect(cold.toRecord().entries).toEqual(resident.toRecord().entries);
  });
});

describe("replica: change signal", () => {
  it("notifies after an observable apply settles and stops on unsubscribe", () => {
    const replica = createReplica();
    let fired = 0;
    const unsub = replica.subscribe(() => {
      fired += 1;
    });

    ingest(
      replica,
      put({ actionId: "a_1", updateId: "u_1", fields: { title: leaf("Todo", "u_1", 10) } }),
      1,
    );
    expect(fired).toBe(1);
    expect(replica.revision).toBe(1);

    replica.optimistic(
      put({ actionId: "a_2", updateId: "u_2", fields: { title: leaf("Next", "u_2", 20) } }),
    );
    expect(fired).toBe(2);

    replica.discard("a_2");
    expect(fired).toBe(3);

    unsub();
    replica.discard("a_1");
    expect(fired).toBe(3);
  });

  it("fires for a no-op write too, leaving the revision to say nothing changed", () => {
    const replica = createReplica();
    let fired = 0;
    replica.subscribe(() => {
      fired += 1;
    });
    ingest(
      replica,
      put({
        actionId: "a_1",
        updateId: "u_1",
        ms: 20,
        fields: { title: leaf("Todo", "u_1", 20) },
      }),
      1,
    );
    const revision = replica.revision;

    ingest(
      replica,
      patch({
        actionId: "a_2",
        updateId: "u_2",
        gsn: 2,
        ms: 10,
        fields: { title: leaf("Older", "u_2", 10) },
      }),
      2,
    );
    expect(replica.revision).toBe(revision);
    expect(fired).toBe(2);
  });

  it("notifies on load, which replaces the journal wholesale", () => {
    const replica = createReplica();
    let fired = 0;
    replica.subscribe(() => {
      fired += 1;
    });

    replica.load(recordOf([entity({ id: "e_9", model: "note" })], { revision: 7 }));

    expect(fired).toBe(1);
    expect(replica.revision).toBe(7);
    expect(replica.get("e_9")?.model).toBe("note");
  });
});

describe("replica: evict (#499)", () => {
  it("drops rows and their adjacency, journaling each removal and ignoring absent ids", () => {
    const replica = createReplica();
    ingest(replica, relationship("a_r", "src_1", "tgt_1", 1, 1), 1);
    ingest(replica, membership("a_m", "m_1", "grp_1", "e_1", 2, 2), 2);
    let fired = 0;
    replica.subscribe(() => {
      fired += 1;
    });

    expect(replica.evict(["src_1", "m_1", "missing", "src_1"])).toBe(4);

    expect(replica.get("src_1")).toBeUndefined();
    expect(replica.get("m_1")).toBeUndefined();
    expect(replica.iterate("page")).toEqual([]);
    expect(replica.iterate("ebb")).toEqual([]);
    expect(replica.relationships({ as: "author", type: "wrote", sourceId: "src_1" })).toEqual([]);
    expect(replica.relationships({ as: "author", type: "wrote", targetId: "tgt_1" })).toEqual([]);
    expect(replica.memberships({ groupId: "grp_1" })).toEqual([]);
    expect(replica.memberships({ entityId: "e_1" })).toEqual([]);
    expect(replica.membershipLinks("e_1")).toEqual([]);
    expect(fired).toBe(1);
    expect(replica.changesSince(2)).toEqual([
      {
        revision: 3,
        id: "src_1",
        kind: "membership",
        deleted: false,
        membership: "left",
        models: ["page"],
        delta: {
          edges: [{ as: "author", type: "wrote", added: [], removed: ["tgt_1"] }],
          existence: { added: [], removed: ["ebb/link"] },
          membership: { before: null, after: null },
        },
      },
      {
        revision: 4,
        id: "m_1",
        kind: "membership",
        deleted: false,
        membership: "left",
        models: ["ebb"],
        delta: {
          edges: [],
          existence: { added: [], removed: ["ebb/membership"] },
          membership: {
            before: { entityId: "e_1", groupId: "grp_1" },
            after: null,
          },
        },
      },
    ]);

    // A repeat eviction removes nothing, so it neither bumps nor notifies.
    expect(replica.evict(["r_1", "missing"])).toBe(4);
    expect(fired).toBe(1);
  });
});

describe("replica: journal capacity (#499)", () => {
  const seed = (replica: Replica, count: number): void => {
    for (let i = 1; i <= count; i += 1) {
      ingest(
        replica,
        put({
          actionId: `a_${i}`,
          updateId: `u_${i}`,
          entityId: `e_${i}`,
          gsn: i,
          ms: i,
          fields: { title: leaf(`Row ${i}`, `u_${i}`, i) },
        }),
        i,
      );
    }
  };

  it("bounds the retained journal and moves the floor to the newest drop", () => {
    const replica = createReplica({ journalCapacity: 3 });
    for (let i = 1; i <= 6; i += 1) {
      ingest(
        replica,
        put({
          actionId: `a_${i}`,
          updateId: `u_${i}`,
          entityId: `e_${i}`,
          gsn: i,
          ms: i,
          fields: { title: leaf(`Row ${i}`, `u_${i}`, i) },
        }),
        i,
      );
      expect(replica.stats().changes).toBeLessThanOrEqual(3);
    }

    expect(replica.revision).toBe(6);
    expect(replica.changeFloor).toBe(3);
    expect(replica.stats().changeFloor).toBe(replica.changeFloor);
    expect(replica.stats().changes).toBe(3);
    // A cursor older than the floor cannot be served: the gap says reload.
    expect(replica.changesSince(0)).toEqual([]);
    expect(replica.changesSince(2)).toEqual([]);
    expect(replica.changesSince(replica.changeFloor)).toEqual([
      {
        revision: 4,
        id: "e_4",
        kind: "membership",
        deleted: false,
        membership: "entered",
        models: ["todo"],
        delta: moved({ existence: { added: ["todo/title"], removed: [] } }),
      },
      {
        revision: 5,
        id: "e_5",
        kind: "membership",
        deleted: false,
        membership: "entered",
        models: ["todo"],
        delta: moved({ existence: { added: ["todo/title"], removed: [] } }),
      },
      {
        revision: 6,
        id: "e_6",
        kind: "membership",
        deleted: false,
        membership: "entered",
        models: ["todo"],
        delta: moved({ existence: { added: ["todo/title"], removed: [] } }),
      },
    ]);
  });

  it("keeps the journal unbounded for a non-positive or non-finite capacity", () => {
    for (const capacity of [0, -1, Number.POSITIVE_INFINITY, Number.NaN]) {
      const replica = createReplica({ journalCapacity: capacity });
      seed(replica, 5);
      expect(replica.changeFloor).toBe(0);
      expect(replica.stats().changes).toBe(5);
      expect(replica.changesSince(0)).toHaveLength(5);
    }
  });

  it("resets the journal and the floor to the loaded record", () => {
    const replica = createReplica({ journalCapacity: 2 });
    seed(replica, 3);
    expect(replica.changeFloor).toBe(1);
    expect(replica.stats().changes).toBe(2);

    const record = recordOf([entity({ id: "e_9", model: "note" })], {
      position: 9,
      revision: 2,
    });
    // The record is older than the resident revision, so load moves the
    // revision forward rather than backwards.
    expect(replica.load(record)).toBe(4);

    // The loaded record is the new complete baseline: no retained changes and
    // a floor at its revision, so only a later cursor is served.
    expect(replica.changeFloor).toBe(4);
    expect(replica.stats()).toEqual({
      entities: 1,
      byModel: { note: 1 },
      revision: 4,
      position: 9,
      changes: 0,
      changeFloor: 4,
      readsInFlight: 0,
      residency: {
        held: 0,
        inGrace: 0,
        resident: 0,
        timers: 0,
        oldestInGraceMs: 0,
        byComponent: {},
      },
      components: 0,
    });
    expect(replica.changesSince(0)).toEqual([]);
    expect(replica.changesSince(4)).toEqual([]);
  });
  it("advances the revision when load replaces an equal-revision base", () => {
    const replica = createReplica();
    const record = recordOf([entity({ id: "e_9", model: "note" })], {
      position: 4,
      revision: 2,
    });

    expect(replica.load(record)).toBe(2);
    expect(replica.load(record)).toBe(3);
    expect(replica.changeFloor).toBe(3);
  });
});

describe("replica: retained bytes by category (#966)", () => {
  const emptyBytes = {
    rows: 0,
    values: 0,
    index: 0,
    journal: 0,
    unconfirmedWrites: 0,
    total: 0,
  };

  it("is empty before anything is materialized", () => {
    expect(createReplica().bytes()).toEqual(emptyBytes);
  });

  it("splits a loaded row into its envelope, values, and index", () => {
    const row = entity({
      data: { fields: { title: leaf("Hello", "u_1", 1), icon: leaf("📄", "u_2", 1) } },
    });
    const replica = createReplica();
    replica.load(recordOf([row]));

    const bytes = replica.bytes();
    // `rows` counts the entry envelope and `values` its always-resident fields;
    // the index's own maps are the third category.
    expect(bytes.rows).toBe(
      Buffer.byteLength(
        JSON.stringify({
          id: row.id,
          model: row.model,
          exists: row.exists,
          created_hlc: row.created_hlc,
          updated_hlc: row.updated_hlc,
          deleted_hlc: row.deleted_hlc,
          last_gsn: row.last_gsn,
        }),
        "utf8",
      ),
    );
    expect(bytes.values).toBe(Buffer.byteLength(JSON.stringify(row.data.fields), "utf8"));
    expect(bytes.index).toBeGreaterThan(0);
    expect(bytes.journal).toBe(0);
    expect(bytes.unconfirmedWrites).toBe(0);
    expect(bytes.total).toBe(bytes.rows + bytes.values + bytes.index);
  });

  it("counts an optimistic write as unconfirmed until it is discarded", () => {
    const replica = createReplica();
    const action = put({
      actionId: "a_1",
      updateId: "u_1",
      ms: 10,
      fields: { title: leaf("Local", "u_1", 10) },
    });

    replica.optimistic(action);
    const during = replica.bytes();
    expect(during.unconfirmedWrites).toBeGreaterThan(0);
    // The base never saw the write: its rows and values are still the empty base.
    expect(during.rows).toBe(0);
    expect(during.values).toBe(0);

    replica.discard("a_1");
    expect(replica.bytes()).toMatchObject({ rows: 0, values: 0, unconfirmedWrites: 0 });
  });

  it("keeps an optimistic view of a base row out of the base categories", () => {
    const replica = createReplica();
    ingest(
      replica,
      put({ actionId: "a_1", updateId: "u_1", ms: 10, fields: { title: leaf("Base", "u_1", 10) } }),
      1,
    );
    const base = replica.bytes();

    replica.optimistic(
      patch({
        actionId: "a_2",
        updateId: "u_2",
        gsn: 2,
        ms: 20,
        fields: { title: leaf("Local", "u_2", 20) },
      }),
    );
    const during = replica.bytes();

    expect(during.rows).toBe(base.rows);
    expect(during.values).toBe(base.values);
    expect(during.unconfirmedWrites).toBeGreaterThan(0);
    expect(during.total).toBeGreaterThan(base.total);
  });

  it("counts the journal it retains", () => {
    const replica = createReplica();
    const empty = replica.bytes();
    ingest(
      replica,
      put({ actionId: "a_1", updateId: "u_1", ms: 10, fields: { title: leaf("One", "u_1", 10) } }),
      1,
    );
    const one = replica.bytes();
    expect(one.journal).toBeGreaterThan(empty.journal);

    ingest(
      replica,
      patch({
        actionId: "a_2",
        updateId: "u_2",
        gsn: 2,
        ms: 20,
        fields: { title: leaf("Two", "u_2", 20) },
      }),
      2,
    );
    expect(replica.bytes().journal).toBeGreaterThan(one.journal);

    // `load` replaces the journal, so the account returns to the record's.
    replica.load(recordOf([entity()], { position: 2, revision: 3 }));
    const loaded = replica.bytes();
    expect(loaded.journal).toBe(0);
    expect(loaded.total).toBe(loaded.rows + loaded.values + loaded.index);
  });
});

describe("replica: stats (#499)", () => {
  it("counts an optimistic row the composed view exposes", () => {
    const replica = createReplica();
    replica.optimistic(
      put({
        actionId: "a_1",
        updateId: "u_1",
        ms: 10,
        fields: { title: leaf("Local", "u_1", 10) },
      }),
    );

    expect(replica.stats()).toMatchObject({
      entities: 1,
      byModel: { todo: 1 },
      revision: 1,
    });
  });

  it("reports materialized counts by model, the revision, and the durable position", () => {
    const replica = createReplica();
    ingest(
      replica,
      put({ actionId: "a_1", updateId: "u_1", ms: 10, fields: { title: leaf("Todo", "u_1", 10) } }),
      3,
    );
    ingest(
      replica,
      put({
        actionId: "a_2",
        updateId: "u_2",
        entityId: "e_2",
        model: "note",
        gsn: 2,
        ms: 20,
        fields: { title: leaf("Note", "u_2", 20) },
      }),
      5,
    );
    ingest(replica, remove({ actionId: "a_3", updateId: "u_3", gsn: 3, ms: 30 }), 7);

    // A tombstone is still a materialized row, so both counts include it.
    expect(replica.stats()).toEqual({
      entities: 2,
      byModel: { todo: 1, note: 1 },
      revision: 3,
      position: 7,
      changes: 3,
      changeFloor: 0,
      readsInFlight: 0,
      residency: {
        held: 0,
        inGrace: 0,
        resident: 0,
        timers: 0,
        oldestInGraceMs: 0,
        byComponent: {},
      },
      components: 2,
    });
  });
});

describe("replica: a row a read installs from the store (#500)", () => {
  const documentRow = (id: string, text = `body ${id}`): Entity =>
    entity({
      id,
      model: "document",
      data: { fields: { text: leaf(text, `u_${id}`, 5) } },
      last_gsn: 5,
    });

  const reader =
    (rows: Record<string, Entity>, reads: string[] = []) =>
    async (id: string): Promise<Entity | null> => {
      reads.push(id);
      return rows[id] ?? null;
    };

  it("reads a cold component through the store as residency, never as content", async () => {
    const rows = { doc_1: documentRow("doc_1") };
    const reads: string[] = [];
    const replica = createReplica({
      readComponent: reader(rows, reads),
    });
    let fired = 0;
    replica.subscribe(() => {
      fired += 1;
    });

    const row = await replica.read("doc_1", ["document/text"]);

    expect(row).toEqual(documentRow("doc_1"));
    expect(reads).toEqual(["doc_1"]);
    expect(replica.get("doc_1")).toEqual(documentRow("doc_1"));
    expect(replica.iterate("document")).toEqual([documentRow("doc_1")]);
    // A read installs a value; it is not a content change, so nothing journals
    // and the revision a derived reader tracks does not move.
    expect(replica.revision).toBe(0);
    expect(replica.changesSince(0)).toEqual([]);
    // The read released its hold before returning. A leaf is always resident
    // in its row entry, and a non-removable value never enters grace, so the
    // release leaves no residency key behind.
    expect(replica.stats().residency).toEqual({
      held: 0,
      inGrace: 0,
      resident: 0,
      timers: 0,
      oldestInGraceMs: 0,
      byComponent: {},
    });
    expect(fired).toBe(1);
  });

  it("misses on a cold read that reads nothing, then installs on a later read", async () => {
    const rows: Record<string, Entity> = {};
    const reads: string[] = [];
    const replica = createReplica({
      readComponent: reader(rows, reads),
    });

    expect(await replica.read("doc_1", ["document/text"])).toBeNull();
    expect(replica.get("doc_1")).toBeUndefined();
    expect(replica.revision).toBe(0);
    expect(replica.stats().residency).toEqual({
      held: 0,
      inGrace: 0,
      resident: 0,
      timers: 0,
      oldestInGraceMs: 0,
      byComponent: {},
    });

    rows.doc_1 = documentRow("doc_1");
    expect(await replica.read("doc_1", ["document/text"])).toEqual(documentRow("doc_1"));
    expect(reads).toEqual(["doc_1", "doc_1"]);
  });

  it("coalesces concurrent reads and shares the warm value without another read", async () => {
    const rows = { doc_1: documentRow("doc_1") };
    const reads: string[] = [];
    const replica = createReplica({
      readComponent: reader(rows, reads),
    });

    const [first, second] = await Promise.all([
      replica.read("doc_1", ["document/text"]),
      replica.read("doc_1", ["document/text"]),
    ]);
    expect(first).toEqual(documentRow("doc_1"));
    expect(second).toEqual(first);
    expect(reads).toEqual(["doc_1"]);

    const revision = replica.revision;
    expect(await replica.read("doc_1", ["document/text"])).toEqual(documentRow("doc_1"));
    expect(reads).toEqual(["doc_1"]);
    expect(replica.revision).toBe(revision);
  });

  it("retries the store after a read rejects, and applies the writes that waited", async () => {
    // `note/title` is held, `note/body` is not: a wedged read must lose neither
    // the held write that lands behind it nor the next attempt at the body.
    const stored = entity({
      id: "note_1",
      model: "note",
      data: { fields: { title: leaf("One", "u_title", 10), body: leaf("body", "u_body", 10) } },
      created_hlc: makeHlc(10),
      updated_hlc: makeHlc(10),
      last_gsn: 10,
    });
    const reads: string[] = [];
    let down = true;
    const replica = createReplica({
      residencyTtlMs: 0,
      readComponent: async (id, component) => {
        reads.push(`${id}:${component}`);
        if (down) throw new Error("store down");
        return stored;
      },
    });

    await expect(replica.read("note_1", ["note/body"])).rejects.toThrow("store down");
    // A read that installed nothing leaves neither a claim nor bookkeeping.
    expect(replica.stats().residency).toMatchObject({
      held: 0,
      inGrace: 0,
      resident: 0,
    });
    expect(replica.stats().readsInFlight).toBe(0);

    ingest(
      replica,
      patch({
        actionId: "a_1",
        updateId: "u_1",
        entityId: "note_1",
        model: "note",
        gsn: 1,
        ms: 20,
        fields: { title: leaf("Renamed", "u_1", 20) },
      }),
      1,
    );

    // The row is not wedged: the held write landed, and the next read asks the
    // store again instead of replaying the stale rejection.
    expect(replica.get("note_1")?.data.fields.title).toEqual(leaf("Renamed", "u_1", 20));
    down = false;
    const loaded = await replica.read("note_1", ["note/body"]);

    expect(reads).toEqual(["note_1:note/body", "note_1:note/body"]);
    expect(loaded?.data.fields.body).toEqual(leaf("body", "u_body", 10));
    expect(loaded?.data.fields.title).toEqual(leaf("Renamed", "u_1", 20));
    expect(replica.stats().residency).toMatchObject({ held: 0, inGrace: 0, resident: 0 });
    expect(replica.stats().readsInFlight).toBe(0);
  });

  it("retries the store after a read throws synchronously", async () => {
    const stored = entity({
      id: "note_1",
      model: "note",
      data: { fields: { title: leaf("One", "u_title", 10), body: leaf("body", "u_body", 10) } },
      created_hlc: makeHlc(10),
      updated_hlc: makeHlc(10),
      last_gsn: 10,
    });
    const reads: string[] = [];
    let down = true;
    const replica = createReplica({
      residencyTtlMs: 0,
      readComponent: (id, component) => {
        reads.push(`${id}:${component}`);
        if (down) throw new Error("sync boom");
        return Promise.resolve(stored);
      },
    });

    await expect(replica.read("note_1", ["note/body"])).rejects.toThrow("sync boom");

    down = false;
    const loaded = await replica.read("note_1", ["note/body"]);

    expect(reads).toEqual(["note_1:note/body", "note_1:note/body"]);
    expect(loaded?.data.fields.body).toEqual(leaf("body", "u_body", 10));
    expect(replica.stats().residency).toMatchObject({ held: 0, inGrace: 0, resident: 0 });
    expect(replica.stats().readsInFlight).toBe(0);
  });

  it("shares one read failure with the readers waiting on it, then retries", async () => {
    const reads: string[] = [];
    let down = true;
    const replica = createReplica({
      residencyTtlMs: 0,
      readComponent: async (id) => {
        reads.push(id);
        if (down) throw new Error("store down");
        return documentRow("doc_1");
      },
    });

    const [first, second] = await Promise.allSettled([
      replica.read("doc_1", ["document/text"]),
      replica.read("doc_1", ["document/text"]),
    ]);
    expect(first.status).toBe("rejected");
    expect(second.status).toBe("rejected");
    // One store read served both callers.
    expect(reads).toEqual(["doc_1"]);
    expect(replica.stats().residency).toMatchObject({ held: 0, resident: 0 });
    expect(replica.stats().readsInFlight).toBe(0);

    down = false;
    expect(await replica.read("doc_1", ["document/text"])).toEqual(documentRow("doc_1"));
    expect(reads).toEqual(["doc_1", "doc_1"]);
  });

  it("replays a write behind a read that installs nothing into the indices and the journal", async () => {
    // `ebb/link` is held, `page/body` is not. The read installs nothing, so the
    // write that arrived during it must reach the replica whole: the base, the
    // component index, the adjacency index, the journal, and the subscribers.
    let deliver!: (row: Entity | null) => void;
    const replica = createReplica({
      residencyTtlMs: 0,
      readComponent: () =>
        new Promise<Entity | null>((resolve) => {
          deliver = resolve;
        }),
    });
    const seen: string[] = [];
    replica.subscribe(() => {
      seen.push(replica.components("ebb/link").join(","));
    });

    const reading = replica.read("page_1", ["page/body"]);
    ingest(replica, relationship("a_1", "page_1", "target_1", 1, 10), 1);
    deliver(null);
    await reading;

    expect(replica.components("ebb/link")).toEqual(["page_1"]);
    expect(replica.relationships({ as: "author", type: "wrote", targetId: "target_1" })).toEqual([
      "page_1",
    ]);
    // The install is residency and journals nothing, so what a reader sees is
    // the row arriving with the replayed edge: it entered its model, and the
    // notification a subscriber receives last carries the edge.
    expect(replica.changesSince(0)).toEqual([
      {
        revision: 1,
        id: "page_1",
        kind: "membership",
        deleted: false,
        membership: "entered",
        models: ["page"],
        delta: {
          edges: [{ as: "author", type: "wrote", added: ["target_1"], removed: [] }],
          existence: { added: ["ebb/link"], removed: [] },
          membership: { before: null, after: null },
        },
      },
    ]);
    expect(seen.at(-1)).toBe("page_1");
  });

  it("replays a write behind a rejected read into the indices and the journal", async () => {
    let deliver!: (error: Error) => void;
    const replica = createReplica({
      residencyTtlMs: 0,
      readComponent: () =>
        new Promise<Entity | null>((_resolve, reject) => {
          deliver = reject;
        }),
    });

    const reading = replica.read("page_1", ["page/body"]);
    ingest(replica, relationship("a_1", "page_1", "target_1", 1, 10), 1);
    deliver(new Error("store down"));
    await expect(reading).rejects.toThrow("store down");

    expect(replica.components("ebb/link")).toEqual(["page_1"]);
    expect(replica.relationships({ as: "author", type: "wrote", targetId: "target_1" })).toEqual([
      "page_1",
    ]);
    expect(replica.changesSince(0)).toEqual([
      {
        revision: 1,
        id: "page_1",
        kind: "membership",
        deleted: false,
        membership: "entered",
        models: ["page"],
        delta: {
          edges: [{ as: "author", type: "wrote", added: ["target_1"], removed: [] }],
          existence: { added: ["ebb/link"], removed: [] },
          membership: { before: null, after: null },
        },
      },
    ]);
  });

  it("republishes an overlaid row when a buffered write replays", async () => {
    let deliver!: (row: Entity | null) => void;
    const replica = createReplica({
      residencyTtlMs: 0,
      readComponent: () =>
        new Promise<Entity | null>((resolve) => {
          deliver = resolve;
        }),
    });
    ingest(
      replica,
      put({
        actionId: "a_1",
        updateId: "u_1",
        entityId: "page_1",
        model: "page",
        gsn: 1,
        ms: 10,
        fields: { title: leaf("One", "u_1", 10) },
      }),
      1,
    );
    replica.optimistic({
      id: "a_opt",
      actor_id: "user_2",
      hlc: makeHlc(15),
      gsn: 0,
      updates: [
        {
          id: "u_opt",
          subject_id: "page_1",
          component: componentName("page", "title"),
          method: "merge",
          data: leaf("Local", "u_opt", 15),
        },
      ],
    });
    expect(replica.get("page_1")?.data.fields.title).toEqual(leaf("Local", "u_opt", 15));

    const reading = replica.read("page_1", ["page/body"]);
    ingest(
      replica,
      put({
        actionId: "a_2",
        updateId: "u_2",
        entityId: "page_1",
        model: "page",
        gsn: 2,
        ms: 30,
        fields: { title: leaf("Remote", "u_2", 30) },
      }),
      2,
    );
    deliver(null);
    await reading;

    // The remote write beats the local one, so the composed view must be
    // republished: `get` reads the base plus the overlay, and the two cannot
    // disagree about what the row now holds.
    expect(replica.base("page_1")?.data.fields.title).toEqual(leaf("Remote", "u_2", 30));
    expect(replica.get("page_1")?.data.fields.title).toEqual(leaf("Remote", "u_2", 30));
  });

  it("replays the writes a read leaves behind when the store row lacks the component", async () => {
    let deliver!: (row: Entity) => void;
    const replica = createReplica({
      residencyTtlMs: 0,
      readComponent: () =>
        new Promise<Entity>((resolve) => {
          deliver = resolve;
        }),
    });

    const reading = replica.read("page_1", ["page/body"]);
    ingest(
      replica,
      put({
        actionId: "a_1",
        updateId: "u_1",
        entityId: "page_1",
        model: "page",
        gsn: 1,
        ms: 20,
        fields: { title: leaf("Remote", "u_1", 20) },
      }),
      1,
    );
    // A store row without the requested component refuses the install; the
    // write that waited behind it still lands.
    deliver(
      entity({
        id: "page_1",
        model: "page",
        data: { fields: { title: leaf("Store", "u_store", 5) } },
        last_gsn: 5,
      }),
    );

    expect((await reading)?.data.fields.title).toEqual(leaf("Remote", "u_1", 20));
    expect(replica.get("page_1")?.data.fields.title).toEqual(leaf("Remote", "u_1", 20));
    expect(replica.changesSince(0)).toEqual([
      {
        revision: 1,
        id: "page_1",
        kind: "membership",
        deleted: false,
        membership: "entered",
        models: ["page"],
        delta: moved({ existence: { added: ["page/title"], removed: [] } }),
      },
    ]);
  });

  it("keeps no per-read bookkeeping once the reads settle", async () => {
    const rows: Record<string, Entity> = {};
    for (let i = 1; i <= 50; i += 1) rows[`doc_${i}`] = documentRow(`doc_${i}`);
    const replica = createReplica({
      residencyTtlMs: 0,
      readComponent: reader(rows),
    });

    for (const id of Object.keys(rows)) await replica.read(id, ["document/text"]);

    // The leaf values are warm in their row entries; the read path kept
    // nothing else. A leftover entry would show up here as a row with a read
    // it never settled.
    expect(replica.stats().readsInFlight).toBe(0);
    expect(replica.stats().residency).toMatchObject({ held: 0, inGrace: 0, resident: 0 });
  });

  it("drops the reads in flight on load", async () => {
    let deliver!: (row: Entity) => void;
    const replica = createReplica({
      residencyTtlMs: 0,
      readComponent: () =>
        new Promise<Entity>((resolve) => {
          deliver = resolve;
        }),
    });

    const reading = replica.read("doc_1", ["document/text"]);
    expect(replica.stats().readsInFlight).toBe(1);

    replica.load(recordOf([entity({ id: "e_9", model: "todo" })], { revision: 5 }));
    expect(replica.stats().readsInFlight).toBe(0);

    deliver(documentRow("doc_1"));
    expect(await reading).toBeNull();
    expect(replica.get("doc_1")).toBeUndefined();
  });

  it("holds the key from before the store read until the value is installed", async () => {
    let deliver!: (row: Entity) => void;
    const replica = createReplica({
      residencyTtlMs: 1_000,
      readComponent: () =>
        new Promise<Entity>((resolve) => {
          deliver = resolve;
        }),
    });

    const reading = replica.read("doc_1", ["document/text"]);
    expect(replica.stats().residency).toMatchObject({
      held: 1,
      inGrace: 0,
      resident: 1,
      byComponent: { "document/text": { held: 1, inGrace: 0 } },
    });

    deliver(documentRow("doc_1"));
    expect(await reading).toEqual(documentRow("doc_1"));
    // The leaf is non-removable: releasing its last hold removes the key at
    // once rather than timing it out into grace.
    expect(replica.stats().residency).toEqual({
      held: 0,
      inGrace: 0,
      resident: 0,
      timers: 0,
      oldestInGraceMs: 0,
      byComponent: {},
    });
  });

  it("replays updates that land while a cold read is reading", async () => {
    let release!: (row: Entity) => void;
    const replica = createReplica({
      residencyTtlMs: 0,
      readComponent: () =>
        new Promise<Entity>((resolve) => {
          release = resolve;
        }),
    });

    const reading = replica.read("doc_1", ["document/text"]);
    ingest(
      replica,
      patch({
        actionId: "a_live",
        updateId: "u_live",
        entityId: "doc_1",
        model: "document",
        gsn: 6,
        ms: 6,
        fields: { text: leaf("live", "u_live", 6) },
      }),
      6,
    );
    release(documentRow("doc_1"));

    expect(await reading).toEqual(
      entity({
        id: "doc_1",
        model: "document",
        data: { fields: { text: leaf("live", "u_live", 6) } },
        updated_hlc: makeHlc(6),
        last_gsn: 6,
      }),
    );
    expect(replica.get("doc_1")?.data.fields.text).toEqual(leaf("live", "u_live", 6));
  });

  it("does not resurrect a row evicted while its read was in flight", async () => {
    let release!: (row: Entity) => void;
    const replica = createReplica({
      residencyTtlMs: 0,
      readComponent: () =>
        new Promise<Entity>((resolve) => {
          release = resolve;
        }),
    });

    const reading = replica.read("doc_1", ["document/text"]);
    replica.evict(["doc_1"]);
    release(documentRow("doc_1"));

    expect(await reading).toBeNull();
    expect(replica.get("doc_1")).toBeUndefined();
  });

  it("does not read or hold a component of an absent row", async () => {
    const replica = createReplica();

    expect(await replica.read("e_1", ["todo/title"])).toBeNull();
    expect(replica.revision).toBe(0);
    expect(replica.stats().residency).toEqual({
      held: 0,
      inGrace: 0,
      resident: 0,
      timers: 0,
      oldestInGraceMs: 0,
      byComponent: {},
    });
  });

  it("keeps a component's value while its claim lives, and drops it when an apply detaches it", async () => {
    const rows = { doc_1: documentRow("doc_1") };
    const replica = createReplica({ readComponent: reader(rows) });
    await replica.read("doc_1", ["document/text"]);

    ingest(
      replica,
      drop({
        actionId: "a_drop",
        updateId: "u_drop",
        entityId: "doc_1",
        model: "document",
        gsn: 9,
        ms: 9,
        fields: { text: leaf(null, "u_drop", 9) },
      }),
      9,
    );

    // The row keeps the model its create named and survives with no component;
    // the value the claim kept goes with the component.
    expect(replica.get("doc_1")?.model).toBe("document");
    expect(replica.get("doc_1")?.data.fields.text).toBeUndefined();
    // The claim has nothing left to keep, so it does not report residency the
    // composed view does not have.
    expect(replica.stats().components).toBe(0);
    expect(replica.stats().residency).toMatchObject({
      held: 0,
      inGrace: 0,
      resident: 0,
      byComponent: {},
    });
  });

  it("keeps applying live updates into a read row", async () => {
    const rows = { doc_1: documentRow("doc_1") };
    const replica = createReplica({ readComponent: reader(rows) });
    await replica.read("doc_1", ["document/text"]);

    ingest(
      replica,
      patch({
        actionId: "a_live",
        updateId: "u_live",
        entityId: "doc_1",
        model: "document",
        gsn: 6,
        ms: 6,
        fields: { text: leaf("live", "u_live", 6) },
      }),
      6,
    );

    expect(replica.get("doc_1")?.data.fields.text).toEqual(leaf("live", "u_live", 6));
  });

  it("materializes a patch that arrives before its create", () => {
    const replica = createReplica();

    ingest(
      replica,
      patch({
        actionId: "a_cold",
        updateId: "u_cold",
        entityId: "doc_1",
        model: "document",
        gsn: 7,
        ms: 7,
        fields: { text: leaf("cold", "u_cold", 7) },
      }),
      7,
    );

    // Nothing declares the component's residency, so the value the log applied
    // is the replica's: it becomes a placeholder row and enters the set.
    expect(replica.get("doc_1")?.data.fields.text).toEqual(leaf("cold", "u_cold", 7));
    expect(replica.get("doc_1")?.exists).toBe(false);
    expect(replica.changesSince(0)).toEqual([
      {
        revision: 1,
        id: "doc_1",
        kind: "membership",
        deleted: false,
        membership: "entered",
        models: ["document"],
        delta: moved({ existence: { added: ["document/text"], removed: [] } }),
      },
    ]);
    expect(replica.toRecord().entries).toHaveLength(1);
  });

  it("keeps 10k loaded rows and installs only the body a read claims", async () => {
    // The #500 shape at 10k documents: the loaded view carries the page rows
    // and no bodies, so a body is the store's to serve.
    const entities: Entity[] = [];
    for (let i = 0; i < 10_000; i += 1) entities.push(entity({ id: `page_${i}`, model: "page" }));
    const rows = { doc_0: documentRow("doc_0") };
    const replica = createReplica({
      readComponent: reader(rows),
    });

    replica.load(recordOf(entities));

    expect(replica.stats()).toMatchObject({
      entities: 10_000,
      byModel: { page: 10_000 },
      residency: { held: 0, inGrace: 0, resident: 0 },
    });
    expect(replica.stats().byModel.document).toBeUndefined();

    await replica.read("doc_0", ["document/text"]);

    expect(replica.stats()).toMatchObject({
      entities: 10_001,
      byModel: { page: 10_000, document: 1 },
      residency: { held: 0, inGrace: 0, resident: 0, byComponent: {} },
    });
  });

  it("evicts a row and its value", async () => {
    const rows = { doc_1: documentRow("doc_1") };
    const replica = createReplica({ readComponent: reader(rows) });
    await replica.read("doc_1", ["document/text"]);
    expect(replica.stats().residency).toMatchObject({ held: 0, inGrace: 0, resident: 0 });

    replica.evict(["doc_1"]);

    expect(replica.get("doc_1")).toBeUndefined();
    expect(replica.stats().components).toBe(0);
    expect(replica.stats().residency).toMatchObject({
      held: 0,
      inGrace: 0,
      resident: 0,
      byComponent: {},
    });
  });

  it("retains every read row", async () => {
    const rows: Record<string, Entity> = {};
    for (let i = 1; i <= 20; i += 1) rows[`doc_${i}`] = documentRow(`doc_${i}`);
    const replica = createReplica({
      readComponent: reader(rows),
    });

    for (const id of Object.keys(rows)) await replica.read(id, ["document/text"]);

    expect(replica.stats().residency).toMatchObject({ held: 0, inGrace: 0, resident: 0 });
    expect(replica.stats().byModel).toEqual({ document: 20 });
  });

  it("persists the row a read installed, so a remount inside the grace period reloads it", async () => {
    const rows = { doc_1: documentRow("doc_1") };
    const replica = createReplica({ readComponent: reader(rows) });
    ingest(
      replica,
      put({ actionId: "a_1", updateId: "u_1", ms: 10, fields: { title: leaf("Todo", "u_1", 10) } }),
      1,
    );
    await replica.read("doc_1", ["document/text"]);

    // The record is a snapshot of the materialized view, not a durability
    // claim: what a read installed is on the row exactly as an applied value is.
    // The record is written in the index's ascending id order.
    expect(replica.toRecord().entries).toEqual([
      entryOf(documentRow("doc_1")),
      entryOf(
        entity({
          id: "e_1",
          model: "todo",
          data: { fields: { title: leaf("Todo", "u_1", 10) } },
          exists: true,
          created_hlc: makeHlc(10),
          updated_hlc: makeHlc(10),
          last_gsn: 1,
        }),
      ),
    ]);
  });

  it("drops every claim on load and adopts the record's rows whole", async () => {
    const rows = { doc_1: documentRow("doc_1") };
    const replica = createReplica({ readComponent: reader(rows) });
    await replica.read("doc_1", ["document/text"]);

    replica.load(
      recordOf([documentRow("doc_2"), entity({ id: "e_1", model: "todo" })], { revision: 5 }),
    );

    // A load replaces the view, so the claim on doc_1's value goes with it and
    // nothing in the record is filtered: the record is the whole base.
    expect(replica.get("doc_1")).toBeUndefined();
    expect(replica.get("doc_2")).toEqual(documentRow("doc_2"));
    expect(replica.get("e_1")?.model).toBe("todo");
    expect(replica.stats()).toMatchObject({
      entities: 2,
      byModel: { document: 1, todo: 1 },
      residency: { held: 0, inGrace: 0, resident: 0 },
    });
  });

  describe("residency grace period", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    /** A map-shaped document: removable, so its value follows holds and grace. */
    const mapRow = (id = "doc_1"): Entity =>
      entity({
        id,
        model: "document",
        data: { fields: { content: map({ text: leaf(`body ${id}`, `u_${id}`, 5) }) } },
        last_gsn: 5,
      });

    it("keeps a store-installed leaf without a grace period, journalling nothing", async () => {
      const rows = { doc_1: documentRow("doc_1") };
      const replica = createReplica({
        residencyTtlMs: 1_000,
        readComponent: reader(rows),
      });
      await replica.read("doc_1", ["document/text"]);
      const revision = replica.revision;

      await vi.advanceTimersByTimeAsync(999);
      expect(replica.get("doc_1")).toEqual(documentRow("doc_1"));
      expect(replica.stats().residency).toEqual({
        held: 0,
        inGrace: 0,
        resident: 0,
        timers: 0,
        oldestInGraceMs: 0,
        byComponent: {},
      });

      await vi.advanceTimersByTimeAsync(1);

      // A leaf is always resident in its row index entry and never enters
      // grace: no timer ran, no revision moved, and no journal entry exists.
      expect(replica.get("doc_1")).toEqual(documentRow("doc_1"));
      expect(replica.revision).toBe(revision);
      expect(replica.changesSince(revision)).toEqual([]);
      expect(replica.stats().residency).toEqual({
        held: 0,
        inGrace: 0,
        resident: 0,
        timers: 0,
        oldestInGraceMs: 0,
        byComponent: {},
      });
    });

    it("cancels a removable value's pending expiry when a read lands inside grace", async () => {
      const reads: string[] = [];
      const replica = createReplica({
        residencyTtlMs: 1_000,
        readComponent: async (id) => {
          reads.push(id);
          return mapRow(id);
        },
      });
      await replica.read("doc_1", ["document/content"]);

      await vi.advanceTimersByTimeAsync(600);
      await replica.read("doc_1", ["document/content"]);
      expect(reads).toEqual(["doc_1"]);

      await vi.advanceTimersByTimeAsync(600);
      expect(replica.isComponentResident("doc_1", "document/content")).toBe(true);

      await vi.advanceTimersByTimeAsync(400);
      expect(replica.isComponentResident("doc_1", "document/content")).toBe(false);
      expect(reads).toEqual(["doc_1"]);
      expect(replica.components("document/content")).toEqual(["doc_1"]);
    });

    it("never expires a removable value under a live hold", async () => {
      let deliver!: (row: Entity) => void;
      const replica = createReplica({
        residencyTtlMs: 1_000,
        readComponent: () =>
          new Promise<Entity>((resolve) => {
            deliver = resolve;
          }),
      });

      const reading = replica.read("doc_1", ["document/content"]);
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      deliver(mapRow());

      expect(await reading).toEqual(mapRow());
      expect(replica.isComponentResident("doc_1", "document/content")).toBe(true);

      // The hold kept the value while the read waited; releasing it starts the
      // grace period, which then drops the value without moving the row.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(replica.isComponentResident("doc_1", "document/content")).toBe(false);
      expect(replica.get("doc_1")?.model).toBe("document");
    });

    it("keeps a removable read value indefinitely when the grace period is disabled", async () => {
      const replica = createReplica({
        residencyTtlMs: 0,
        readComponent: async () => mapRow(),
      });
      await replica.read("doc_1", ["document/content"]);

      await vi.advanceTimersByTimeAsync(10 * 60_000);

      expect(replica.isComponentResident("doc_1", "document/content")).toBe(true);
      expect(replica.stats().residency).toMatchObject({
        held: 0,
        inGrace: 1,
        resident: 1,
        timers: 0,
      });
    });

    it("leaves a pending grace timer cancelled when the row is evicted first", async () => {
      const replica = createReplica({
        residencyTtlMs: 1_000,
        readComponent: async () => mapRow(),
      });
      await replica.read("doc_1", ["document/content"]);
      replica.evict(["doc_1"]);
      const revision = replica.revision;

      await vi.advanceTimersByTimeAsync(5_000);

      expect(replica.get("doc_1")).toBeUndefined();
      expect(replica.revision).toBe(revision);
      expect(replica.changesSince(revision)).toEqual([]);
    });
  });
});

describe("replica: a read selects every component (#934)", () => {
  // Three is the issue's repro; twenty is past the window the replica used to
  // hold, so it goes red again if a cap ever comes back.
  const noteId = "note_1";
  const fieldsOf = (count: number): readonly string[] =>
    Array.from({ length: count }, (_, index) => `f_${index}`);
  const componentsOf = (count: number): readonly string[] =>
    fieldsOf(count).map((field) => `note/${field}`);

  const lazyRow = (fields: readonly string[]): Entity =>
    entity({
      id: noteId,
      model: "note",
      data: {
        fields: Object.fromEntries(
          fields.map((field) => [field, leaf(`${field} value`, `u_${field}`, 10)]),
        ),
      },
      created_hlc: makeHlc(10),
      updated_hlc: makeHlc(10),
    });

  /** One read of every component, and the revision it started from. */
  const readEveryComponent = async (
    count: number,
  ): Promise<{ replica: Replica; revision: number }> => {
    const replica = createReplica({
      residencyTtlMs: 0,
      readComponent: async () => lazyRow(fieldsOf(count)),
    });
    ingest(replica, create({ actionId: "a_1", updateId: "u_1", ms: 10 }), 1);
    const revision = replica.revision;
    await replica.read(noteId, componentsOf(count));
    return { replica, revision };
  };

  const expectEveryComponentResident = (
    replica: Replica,
    revision: number,
    count: number,
  ): void => {
    expect(Object.keys(replica.get(noteId)?.data.fields ?? {})).toHaveLength(count);
    expect(
      fieldsOf(count).filter((field) => !replica.isComponentResident(noteId, `note/${field}`)),
    ).toEqual([]);
    // One read, no cap on how many components a row keeps — and residency
    // never moves the revision. Every component here is a leaf, so each stays
    // in the row entry and no residency key is kept.
    expect(replica.revision).toBe(revision);
    const residency = replica.stats().residency;
    expect(residency).toEqual({
      held: 0,
      inGrace: 0,
      resident: 0,
      timers: 0,
      oldestInGraceMs: 0,
      byComponent: {},
    });
  };

  it("returns all three components of a row after all three are read", async () => {
    const { replica, revision } = await readEveryComponent(3);
    expectEveryComponentResident(replica, revision, 3);
  });

  it("returns all twenty components of a row after all twenty are read", async () => {
    const { replica, revision } = await readEveryComponent(20);
    expectEveryComponentResident(replica, revision, 20);
  });
});

describe("replica: content and membership changes (#939)", () => {
  it("journals a create as one membership change that names no component", () => {
    const replica = createReplica();
    ingest(
      replica,
      put({
        actionId: "a_1",
        updateId: "u_1",
        ms: 10,
        fields: { title: leaf("Hello", "u_title", 10), status: leaf("open", "u_status", 10) },
      }),
      1,
    );

    // The row entered the set a reader draws from, which is a fact about the
    // row, not about the components it happened to arrive carrying; the delta
    // names those components, so an existence reader can follow them.
    expect(replica.changesSince(0)).toEqual([
      {
        revision: 1,
        id: "e_1",
        kind: "membership",
        membership: "entered",
        models: ["todo"],
        deleted: false,
        delta: moved({ existence: { added: ["todo/title", "todo/status"], removed: [] } }),
      },
    ]);
  });

  it("journals a delete as one membership change that names no component", () => {
    const replica = createReplica();
    ingest(
      replica,
      put({
        actionId: "a_1",
        updateId: "u_1",
        ms: 10,
        fields: { title: leaf("Hello", "u_title", 10), status: leaf("open", "u_status", 10) },
      }),
      1,
    );
    ingest(replica, remove({ actionId: "a_2", updateId: "u_2", gsn: 2, ms: 20 }), 2);

    expect(replica.changesSince(1)).toEqual([
      {
        revision: 2,
        id: "e_1",
        kind: "membership",
        membership: "left",
        models: ["todo"],
        deleted: true,
        // A tombstone keeps the components it carried, so only the row's place
        // moved: the delete names no pair because the row filed none.
        delta: noMovement,
      },
    ]);
  });

  it("journals a component write as one content change naming that component", () => {
    const replica = createReplica();
    ingest(
      replica,
      put({
        actionId: "a_1",
        updateId: "u_1",
        ms: 10,
        fields: { title: leaf("First", "u_title", 10), status: leaf("open", "u_status", 10) },
      }),
      1,
    );
    ingest(
      replica,
      patch({
        actionId: "a_2",
        updateId: "u_2",
        gsn: 2,
        ms: 20,
        fields: { title: leaf("Second", "u_2", 20) },
      }),
      2,
    );

    expect(replica.changesSince(1)).toEqual([
      {
        revision: 2,
        id: "e_1",
        kind: "content",
        components: ["todo/title"],
        deleted: false,
        delta: noMovement,
      },
    ]);
  });

  it("journals a model change as a membership change naming both models", () => {
    const replica = createReplica();
    // A component write before its create materializes a placeholder under the
    // component's prefix; the create adopts it and names the row's model.
    ingest(
      replica,
      patch({
        actionId: "a_1",
        updateId: "u_1",
        model: "note",
        ms: 10,
        fields: { title: leaf("First", "u_1", 10) },
      }),
      1,
    );
    ingest(replica, create({ actionId: "a_2", updateId: "u_2", model: "todo", gsn: 2, ms: 20 }), 2);

    expect(replica.changesSince(1)).toEqual([
      {
        revision: 2,
        id: "e_1",
        kind: "membership",
        membership: "changed-model",
        models: ["note", "todo"],
        deleted: false,
        delta: {
          edges: [],
          existence: { added: ["todo/title"], removed: ["note/title"] },
          membership: { before: null, after: null },
        },
      },
    ]);
  });

  it("journals an evicted row as a membership change under the model it was filed in", () => {
    const replica = createReplica();
    ingest(
      replica,
      put({ actionId: "a_1", updateId: "u_1", ms: 10, fields: { title: leaf("T", "u_1", 10) } }),
      1,
    );

    replica.evict(["e_1"]);

    expect(replica.changesSince(1)).toEqual([
      {
        revision: 2,
        id: "e_1",
        kind: "membership",
        membership: "left",
        models: ["todo"],
        deleted: false,
        delta: moved({ existence: { added: [], removed: ["todo/title"] } }),
      },
    ]);
  });

  it("journals nothing for a cold read's install or its grace-period release", async () => {
    vi.useFakeTimers();
    const stored = entity({
      id: "doc_1",
      model: "document",
      data: { fields: { text: leaf("body", "u_text", 5) } },
    });
    const rows: Record<string, Entity> = { doc_1: stored };
    const replica = createReplica({
      residencyTtlMs: 1_000,
      readComponent: async (id) => rows[id] ?? null,
    });
    const revision = replica.revision;

    await replica.read("doc_1", ["document/text"]);
    expect(replica.revision).toBe(revision);
    expect(replica.changesSince(revision)).toEqual([]);

    // The release path is residency, not content: the leaf stays in the row
    // index and nothing journals for the grace period ending.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(replica.get("doc_1")).toEqual(stored);
    expect(replica.revision).toBe(revision);
    expect(replica.changesSince(revision)).toEqual([]);
    vi.useRealTimers();
  });

  // The set a read is drawn from is what `get` and `iterate` answer with, which
  describe("a row that arrived as a placeholder", () => {
    it("journals a create as entering its model", () => {
      const replica = createReplica();
      ingest(
        replica,
        put({
          actionId: "a_1",
          updateId: "u_1",
          entityId: "doc_1",
          model: "document",
          ms: 10,
          fields: { text: leaf("body", "u_text", 10) },
        }),
        1,
      );

      // `get` and `iterate` both answer with the row; a reader that scans the
      // model has to be told it arrived, carrying its text.
      expect(replica.get("doc_1")?.model).toBe("document");
      expect(replica.iterate("document").map((row) => row.id)).toEqual(["doc_1"]);
      expect(replica.changesSince(0)).toEqual([
        {
          revision: 1,
          id: "doc_1",
          kind: "membership",
          membership: "entered",
          models: ["document"],
          deleted: false,
          delta: moved({ existence: { added: ["document/text"], removed: [] } }),
        },
      ]);
    });

    it("journals each write to a row that stays visible as a content change", () => {
      const replica = createReplica();
      ingest(
        replica,
        create({ actionId: "a_1", updateId: "u_1", entityId: "doc_1", model: "document", ms: 10 }),
        1,
      );
      const write = (gsn: number, text: string): Action =>
        patch({
          actionId: `a_${gsn}`,
          updateId: `u_${gsn}`,
          entityId: "doc_1",
          model: "document",
          gsn,
          ms: gsn * 10,
          fields: { text: leaf(text, `u_${gsn}`, gsn * 10) },
        });

      ingest(replica, write(2, "first"), 2);
      ingest(replica, write(3, "second"), 3);

      // The row never left the set a read draws from: the first write adds a
      // component, the second changes one, and neither moves the row.
      expect(replica.iterate("document").map((row) => row.id)).toEqual(["doc_1"]);
      expect(replica.changesSince(0)).toEqual([
        {
          revision: 1,
          id: "doc_1",
          kind: "membership",
          membership: "entered",
          models: ["document"],
          deleted: false,
          delta: noMovement,
        },
        {
          revision: 2,
          id: "doc_1",
          kind: "content",
          components: ["document/text"],
          deleted: false,
          delta: moved({ existence: { added: ["document/text"], removed: [] } }),
        },
        {
          revision: 3,
          id: "doc_1",
          kind: "content",
          components: ["document/text"],
          deleted: false,
          delta: noMovement,
        },
      ]);
    });

    it("journals a patch with no create as the placeholder entering its model", () => {
      const replica = createReplica();
      ingest(
        replica,
        patch({
          actionId: "a_1",
          updateId: "u_1",
          entityId: "doc_1",
          model: "document",
          ms: 10,
          fields: { text: leaf("body", "u_text", 10) },
        }),
        1,
      );

      expect(replica.get("doc_1")?.exists).toBe(false);
      expect(replica.iterate("document").map((row) => row.id)).toEqual(["doc_1"]);
      expect(replica.changesSince(0)).toEqual([
        {
          revision: 1,
          id: "doc_1",
          kind: "membership",
          membership: "entered",
          models: ["document"],
          deleted: false,
          delta: moved({ existence: { added: ["document/text"], removed: [] } }),
        },
      ]);
    });
  });

  it("journals the values of a row no model has filed when it is evicted", () => {
    const replica = createReplica();
    // An edge write before its row's create materializes a row no model owns:
    // it is in no model's set, so what leaves is the value it carried.
    ingest(
      replica,
      patch({
        actionId: "a_1",
        updateId: "u_1",
        entityId: "page_1",
        ms: 10,
        fields: { link: map({ author: map({ wrote: map({ target_1: leaf(true, "u_1", 10) }) }) }) },
        keyedComponent: "ebb/link",
      }),
      1,
    );
    expect(replica.get("page_1")?.model).toBe("");

    replica.evict(["page_1"]);

    expect(replica.changesSince(1)).toEqual([
      {
        revision: 2,
        id: "page_1",
        kind: "content",
        components: ["ebb/link"],
        deleted: false,
        delta: {
          edges: [{ as: "author", type: "wrote", added: [], removed: ["target_1"] }],
          existence: { added: [], removed: ["ebb/link"] },
          membership: { before: null, after: null },
        },
      },
    ]);
  });
});

describe("replica: a long-lived hold (#937)", () => {
  const documentRow = (id: string): Entity =>
    entity({
      id,
      model: "document",
      data: { fields: { text: leaf(`body ${id}`, `u_${id}`, 5) } },
      last_gsn: 5,
    });
  const reader =
    (rows: Record<string, Entity>, reads: string[] = []) =>
    async (id: string): Promise<Entity | null> => {
      reads.push(id);
      return rows[id] ?? null;
    };

  it("holds one value for two callers and clears its key on the last release", async () => {
    const rows = { doc_1: documentRow("doc_1") };
    const reads: string[] = [];
    const replica = createReplica({
      residencyTtlMs: 1_000,
      readComponent: reader(rows, reads),
    });

    const first = await replica.hold("doc_1", ["document/text"]);
    const second = await replica.hold("doc_1", ["document/text"]);

    // One store read, one value, one residency entry two claims share.
    expect(reads).toEqual(["doc_1"]);
    expect(replica.stats().residency).toMatchObject({
      held: 1,
      inGrace: 0,
      resident: 1,
      byComponent: { "document/text": { held: 1, inGrace: 0 } },
    });

    first();
    first();
    expect(replica.stats().residency).toMatchObject({ held: 1, inGrace: 0 });

    second();
    // The value is a non-removable leaf, so releasing the last hold discards
    // its residency key immediately.
    expect(replica.stats().residency).toMatchObject({ held: 0, inGrace: 0, resident: 0 });
    expect(replica.get("doc_1")).toEqual(documentRow("doc_1"));
  });

  it("keeps a hold on a value the row does not carry out of the table", async () => {
    const replica = createReplica({
      readComponent: async () => documentRow("doc_1"),
    });

    const installed = await replica.hold("doc_1", ["document/text", "document/appendix"]);

    // The store served one component; the absent one installed nothing and
    // keeps no claim it could never release.
    expect(replica.stats().residency).toMatchObject({
      held: 1,
      inGrace: 0,
      resident: 1,
      byComponent: { "document/text": { held: 1, inGrace: 0 } },
    });
    installed();
    expect(replica.stats().residency).toMatchObject({ held: 0, inGrace: 0, resident: 0 });
  });

  it("releases what it held when a later read throws", async () => {
    const replica = createReplica({
      readComponent: async (_id, component) => {
        if (component === "document/appendix") throw new Error("store down");
        return documentRow("doc_1");
      },
    });

    await expect(replica.hold("doc_1", ["document/text", "document/appendix"])).rejects.toThrow(
      "store down",
    );

    // The leaf the first read installed is released, not leaked: no hold is
    // left behind and a non-removable value keeps no grace key.
    expect(replica.stats().residency).toEqual({
      held: 0,
      inGrace: 0,
      resident: 0,
      timers: 0,
      oldestInGraceMs: 0,
      byComponent: {},
    });
  });
});

describe("replica: component index (#798)", () => {
  it("indexes each present component as <type>/<field>, ascending", () => {
    const replica = createReplica();
    ingest(
      replica,
      put({
        actionId: "a_1",
        updateId: "u_1",
        entityId: "e_2",
        gsn: 1,
        ms: 10,
        fields: { title: leaf("B", "u_1", 10), completed: leaf(true, "u_1", 10) },
      }),
      1,
    );
    ingest(
      replica,
      put({
        actionId: "a_2",
        updateId: "u_2",
        entityId: "e_1",
        gsn: 2,
        ms: 20,
        fields: { title: leaf("A", "u_2", 20) },
      }),
      2,
    );

    expect(replica.components("todo/title")).toEqual(["e_1", "e_2"]);
    expect(replica.components("todo/completed")).toEqual(["e_2"]);
    expect(replica.components("todo/note")).toEqual([]);
    expect(replica.components("user/title")).toEqual([]);
  });

  it("follows an optimistic write and its discard", () => {
    const replica = createReplica();
    ingest(
      replica,
      put({
        actionId: "a_1",
        updateId: "u_1",
        ms: 10,
        fields: { title: leaf("Base", "u_1", 10) },
      }),
      1,
    );
    const local = patch({
      actionId: "a_local",
      updateId: "u_local",
      gsn: 0,
      ms: 20,
      fields: { note: leaf("Local", "u_local", 20) },
    });

    replica.optimistic(local);
    expect(replica.components("todo/note")).toEqual(["e_1"]);

    replica.discard("a_local");
    expect(replica.components("todo/note")).toEqual([]);
    expect(replica.components("todo/title")).toEqual(["e_1"]);
  });

  it("forgets a component the composed view drops, keeping the row", () => {
    const replica = createReplica();
    ingest(
      replica,
      put({
        actionId: "a_1",
        updateId: "u_1",
        ms: 10,
        fields: { title: leaf("Base", "u_1", 10), note: leaf("note", "u_1", 10) },
      }),
      1,
    );
    ingest(
      replica,
      drop({
        actionId: "a_2",
        updateId: "u_2",
        gsn: 2,
        ms: 20,
        fields: { note: leaf(null, "u_2", 20) },
      }),
      2,
    );

    expect(replica.components("todo/note")).toEqual([]);
    expect(replica.components("todo/title")).toEqual(["e_1"]);
    expect(replica.get("e_1")?.data.fields).toEqual({ title: leaf("Base", "u_1", 10) });
  });

  it("forgets every component of an evicted row", () => {
    const replica = createReplica();
    ingest(
      replica,
      put({
        actionId: "a_1",
        updateId: "u_1",
        ms: 10,
        fields: { title: leaf("Base", "u_1", 10), note: leaf("note", "u_1", 10) },
      }),
      1,
    );

    replica.evict(["e_1"]);

    expect(replica.components("todo/title")).toEqual([]);
    expect(replica.components("todo/note")).toEqual([]);
  });

  it("rebuilds from a loaded record, which never persists it", () => {
    const replica = createReplica();
    ingest(
      replica,
      put({
        actionId: "a_1",
        updateId: "u_1",
        ms: 10,
        fields: { title: leaf("Base", "u_1", 10), note: leaf("note", "u_1", 10) },
      }),
      1,
    );
    const record = replica.toRecord();
    expect(record).not.toHaveProperty("components");

    const hydrated = createReplica();
    hydrated.load(record);

    expect(hydrated.components("todo/title")).toEqual(["e_1"]);
    expect(hydrated.components("todo/note")).toEqual(["e_1"]);
  });
});

describe("replica: the persisted record (#943)", () => {
  const sequence = (replica: Replica): void => {
    ingest(
      replica,
      put({
        actionId: "a_1",
        updateId: "u_1",
        entityId: "note_1",
        model: "note",
        ms: 10,
        fields: { title: leaf("One", "u_title", 10), body: leaf("body", "u_body", 10) },
      }),
      1,
    );
    ingest(
      replica,
      patch({
        actionId: "a_2",
        updateId: "u_2",
        entityId: "note_1",
        model: "note",
        gsn: 2,
        ms: 20,
        fields: { title: leaf("One (edited)", "u_title_2", 20) },
      }),
      2,
    );
  };

  it("carries the row list only: no residency declaration and no second version map", () => {
    const replica = createReplica();
    sequence(replica);

    expect(Object.keys(replica.toRecord()).sort()).toEqual([
      "entries",
      "format",
      "position",
      "revision",
    ]);
  });

  it("writes the same record whether a value was applied or read back from the store", async () => {
    const applied = createReplica();
    sequence(applied);

    // The same sequence, but the row is evicted and read back from the store:
    // how a value became resident is not part of what the record persists.
    const stored = entity({
      id: "note_1",
      model: "note",
      data: {
        fields: { title: leaf("One (edited)", "u_title_2", 20), body: leaf("body", "u_body", 10) },
      },
      created_hlc: makeHlc(10),
      updated_hlc: makeHlc(20),
      deleted_hlc: null,
      last_gsn: 2,
    });
    const readBack = createReplica({ readComponent: async () => stored });
    sequence(readBack);
    readBack.evict(["note_1"]);
    await readBack.read("note_1", ["note/title", "note/body"]);

    const after = readBack.toRecord();
    const before = applied.toRecord();
    expect(after.entries).toEqual(before.entries);
  });
});

describe("replica: residency follows the claim (#943)", () => {
  const noteId = "note_1";
  const noteRow = (body = "300 KB body"): Entity =>
    entity({
      id: noteId,
      model: "note",
      data: {
        fields: {
          title: leaf("One", "u_title", 10),
          status: leaf("open", "u_status", 10),
          updated_at: leaf(1, "u_updated", 10),
          body: leaf(body, "u_body", 10),
        },
      },
      created_hlc: makeHlc(10),
      updated_hlc: makeHlc(10),
    });

  const loaded = (row: Entity): Replica => {
    const replica = createReplica({ residencyTtlMs: 0 });
    replica.load(recordOf([row], { position: 1 }));
    return replica;
  };

  it("adopts a loaded record's row whole: nothing decides what to drop", () => {
    const replica = loaded(noteRow());
    const row = replica.get(noteId);

    expect(Object.keys(row?.data.fields ?? {}).sort()).toEqual([
      "body",
      "status",
      "title",
      "updated_at",
    ]);
    expect(replica.components("note/body")).toEqual([noteId]);
    expect(replica.stats()).toMatchObject({
      entities: 1,
      components: 4,
      residency: { held: 0, inGrace: 0, resident: 0 },
    });
    expect(replica.residentComponents(noteId)).toHaveLength(4);
  });

  it("reads a component the replica does not hold through the store in exactly one read", async () => {
    const reads: string[] = [];
    const replica = createReplica({
      residencyTtlMs: 0,
      readComponent: async (id, component) => {
        reads.push(`${id}:${component}`);
        return id === noteId && component === "note/body" ? noteRow() : null;
      },
    });

    const row = await replica.read(noteId, ["note/body"]);

    expect(reads).toEqual([`${noteId}:note/body`]);
    expect(row?.data.fields.body).toEqual(leaf("300 KB body", "u_body", 10));
    expect(replica.stats()).toMatchObject({
      components: 4,
      residency: { held: 0, inGrace: 0, resident: 0, byComponent: {} },
    });
    // The leaf is always resident in its row entry, so a warm re-read reads nothing.
    await replica.read(noteId, ["note/body"]);
    expect(reads).toHaveLength(1);
  });

  it("keeps a leaf a row a read installed without a grace period", async () => {
    vi.useFakeTimers();
    try {
      const reads: string[] = [];
      const replica = createReplica({
        residencyTtlMs: 1_000,
        readComponent: async (id, component) => {
          reads.push(`${id}:${component}`);
          return noteRow();
        },
      });

      await replica.read(noteId, ["note/body"]);
      expect(replica.stats()).toMatchObject({ components: 4, residency: { resident: 0 } });

      await vi.advanceTimersByTimeAsync(1_000);

      // The leaf is part of the row index, so the row stays and a later read
      // is already resident.
      expect(replica.get(noteId)?.data.fields.body).toEqual(leaf("300 KB body", "u_body", 10));
      expect(replica.stats()).toMatchObject({ components: 4, residency: { resident: 0 } });
      await replica.read(noteId, ["note/body"]);
      expect(reads).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not re-read, or expire, a component the log applied", async () => {
    vi.useFakeTimers();
    try {
      const reads: string[] = [];
      const replica = createReplica({
        residencyTtlMs: 1_000,
        readComponent: async (id, component) => {
          reads.push(`${id}:${component}`);
          return noteRow();
        },
      });
      ingest(
        replica,
        put({
          actionId: "a_1",
          updateId: "u_1",
          entityId: noteId,
          model: "note",
          ms: 10,
          fields: {
            title: leaf("One", "u_title", 10),
            status: leaf("open", "u_status", 10),
            updated_at: leaf(1, "u_updated", 10),
            body: leaf("300 KB body", "u_body", 10),
          },
        }),
        1,
      );

      await replica.read(noteId, ["note/body"]);
      expect(reads).toEqual([]);
      await vi.advanceTimersByTimeAsync(1_000);

      expect(replica.get(noteId)?.data.fields.body).toEqual(leaf("300 KB body", "u_body", 10));
    } finally {
      vi.useRealTimers();
    }
  });

  it("persists a row a read installed and reloads it whole", () => {
    const replica = createReplica({
      residencyTtlMs: 0,
      readComponent: async () => noteRow(),
    });

    return replica.read(noteId, ["note/body"]).then(() => {
      const record = replica.toRecord();
      expect(record.entries[0].fields.body).toEqual(leaf("300 KB body", "u_body", 10));

      const hydrated = createReplica();
      hydrated.load(record);
      expect(hydrated.get(noteId)?.data.fields.body).toEqual(leaf("300 KB body", "u_body", 10));
      expect(hydrated.components("note/body")).toEqual([noteId]);
    });
  });

  it("detaches a dropped component and keeps the row", () => {
    const replica = loaded(noteRow());

    ingest(
      replica,
      drop({
        actionId: "a_drop",
        updateId: "u_drop",
        entityId: noteId,
        model: "note",
        gsn: 2,
        ms: 20,
        fields: { body: leaf(null, "u_drop", 20) },
      }),
      2,
    );

    expect(replica.components("note/body")).toEqual([]);
    expect(replica.get(noteId)?.model).toBe("note");
    expect(replica.stats()).toMatchObject({ components: 3 });
  });
});

describe("replica: residency from holds, not declarations (#943)", () => {
  /** The store's copy of a row the replica was never given. */
  const storedNote = (): Entity =>
    entity({
      id: "note_1",
      model: "note",
      data: {
        fields: {
          title: leaf("One", "u_title", 10),
          body: leaf("300 KB body", "u_body", 10),
        },
      },
      created_hlc: makeHlc(10),
      updated_hlc: makeHlc(10),
    });

  it("installs a component a read holds from the store, and keeps the leaf", async () => {
    vi.useFakeTimers();
    try {
      const reads: string[] = [];
      const replica = createReplica({
        residencyTtlMs: 1_000,
        readComponent: async (id, component) => {
          reads.push(`${id}:${component}`);
          return storedNote();
        },
      });

      const release = await replica.hold("note_1", ["note/body"]);

      // No declaration said the value was wanted: the read's hold did.
      expect(reads).toEqual(["note_1:note/body"]);
      expect(replica.isComponentResident("note_1", "note/body")).toBe(true);

      release();
      await vi.advanceTimersByTimeAsync(1_000);

      // The row's values are always-resident leaves, so the row stays.
      expect(replica.get("note_1")?.data.fields.body).toEqual(leaf("300 KB body", "u_body", 10));
      expect(replica.stats().residency).toMatchObject({ held: 0, inGrace: 0, resident: 0 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a row fully resident once every component it carries has a value", () => {
    const replica = createReplica();
    ingest(
      replica,
      put({
        actionId: "a_1",
        updateId: "u_1",
        entityId: "note_1",
        model: "note",
        ms: 10,
        fields: { title: leaf("One", "u_title", 10) },
      }),
      1,
    );

    const row = replica.get("note_1");
    expect(row).toBeDefined();
    expect(replica.fullyResident(row!)).toBe(true);

    const absent = storedNote();
    expect(replica.fullyResident(absent)).toBe(false);

    // The replica's row is whole, but the store's copy carries a body it never
    // installed: that component is not covered, so the store row is the one the
    // mirror rule must refuse.
    const wider = {
      ...row!,
      data: { fields: { ...row!.data.fields, body: leaf("body", "u_body", 10) } },
    };
    expect(replica.fullyResident(wider)).toBe(false);
  });

  it("keeps every component a synced action applies, with no declaration to consult", () => {
    const replica = createReplica();
    ingest(
      replica,
      put({
        actionId: "a_1",
        updateId: "u_1",
        entityId: "note_1",
        model: "note",
        ms: 10,
        fields: { title: leaf("One", "u_title", 10), body: leaf("body", "u_body", 10) },
      }),
      1,
    );

    expect(replica.isComponentResident("note_1", "note/title")).toBe(true);
    expect(replica.isComponentResident("note_1", "note/body")).toBe(true);
    expect(replica.stats().residency.resident).toBe(0);
  });

  it("does not expire a leaf the replica applied itself", async () => {
    vi.useFakeTimers();
    try {
      const replica = createReplica({
        residencyTtlMs: 1_000,
        readComponent: async () => storedNote(),
      });
      ingest(
        replica,
        put({
          actionId: "a_1",
          updateId: "u_1",
          entityId: "note_1",
          model: "note",
          ms: 10,
          fields: { body: leaf("body", "u_body", 10) },
        }),
        1,
      );

      await replica.read("note_1", ["note/body"]);
      await vi.advanceTimersByTimeAsync(1_000);

      expect(replica.get("note_1")?.data.fields.body).toEqual(leaf("body", "u_body", 10));
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("replica: one grace period per value (#943)", () => {
  const noteId = "note_1";
  const twoFieldRow = (): Entity =>
    entity({
      id: noteId,
      model: "note",
      data: {
        fields: { title: leaf("One", "u_title", 10), body: leaf("body", "u_body", 10) },
      },
      created_hlc: makeHlc(10),
      updated_hlc: makeHlc(10),
    });

  it("keeps each removable value on its own grace period while the row stays", async () => {
    vi.useFakeTimers();
    try {
      const mappedRow = (): Entity =>
        entity({
          id: noteId,
          model: "note",
          data: {
            fields: {
              title: map({ text: leaf("One", "u_title", 10) }),
              body: map({ text: leaf("body", "u_body", 10) }),
            },
          },
          created_hlc: makeHlc(10),
          updated_hlc: makeHlc(10),
        });
      const replica = createReplica({
        residencyTtlMs: 1_000,
        readComponent: async () => mappedRow(),
      });

      // The body's read installs the whole row: both map values are resident,
      // and with no hold each starts its own grace period at t=0.
      await replica.read(noteId, ["note/body"]);
      expect(replica.stats().residency).toMatchObject({ held: 0, inGrace: 2, resident: 2 });
      await vi.advanceTimersByTimeAsync(500);
      // A later read of the title holds it, cancelling its first grace and
      // starting a fresh one at t=500. The row is whole, so it does not re-read.
      await replica.read(noteId, ["note/title"]);
      await vi.advanceTimersByTimeAsync(500);

      // t=1000: the body's grace is over and it leaves; the title's is not.
      expect(replica.isComponentResident(noteId, "note/body")).toBe(false);
      expect(replica.isComponentResident(noteId, "note/title")).toBe(true);
      expect(replica.stats().residency).toMatchObject({
        held: 0,
        inGrace: 1,
        resident: 1,
        byComponent: { "note/title": { held: 0, inGrace: 1 } },
      });
      expect(replica.get(noteId)).toBeDefined();
      expect(replica.components("note/body")).toEqual([noteId]);

      // t=1500: the title's own grace ends too; the row and its carried set stay.
      await vi.advanceTimersByTimeAsync(500);
      expect(replica.isComponentResident(noteId, "note/title")).toBe(false);
      expect(replica.stats().residency).toMatchObject({ held: 0, inGrace: 0, resident: 0 });
      expect(replica.get(noteId)?.model).toBe("note");
      expect(replica.components("note/title")).toEqual([noteId]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a row whose only live claim is a component the overlay carries", async () => {
    vi.useFakeTimers();
    try {
      const replica = createReplica({
        residencyTtlMs: 1_000,
        readComponent: async () => ({
          ...twoFieldRow(),
          data: { fields: { title: leaf("One", "u_title", 10) } },
        }),
      });

      await replica.read(noteId, ["note/title"]);
      const write: Action = {
        id: "a_local",
        actor_id: "user_1",
        hlc: makeHlc(20),
        gsn: 0,
        updates: [
          {
            id: "u_local",
            subject_id: noteId,
            component: "note/body",
            method: "replace",
            data: leaf("local body", "u_body", 20),
          },
        ],
      };
      replica.optimistic(write);
      const release = await replica.hold(noteId, ["note/body"]);

      // The row's sibling exists only in the composed view, and this hold is
      // live, so the value stays while the leaf title remains in the row.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(replica.get(noteId)?.data.fields.body).toEqual(leaf("local body", "u_body", 20));
      expect(replica.isComponentResident(noteId, "note/body")).toBe(true);

      release();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(replica.get(noteId)?.data.fields.body).toEqual(leaf("local body", "u_body", 20));
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("replica: applied map values and overlay holds (#972)", () => {
  const createManualClock = (): {
    readonly timers: NonNullable<ReplicaOptions["timers"]>;
    readonly now: () => number;
    advance(ms: number): void;
  } => {
    let clock = 0;
    let nextId = 1;
    const tasks = new Map<number, { at: number; fn: () => void }>();
    const timers: NonNullable<ReplicaOptions["timers"]> = {
      setTimeout: (fn, delayMs) => {
        const id = nextId++;
        tasks.set(id, { at: clock + delayMs, fn });
        return id;
      },
      clearTimeout: (handle) => {
        tasks.delete(handle as unknown as number);
      },
    };
    return {
      timers,
      now: () => clock,
      advance: (ms) => {
        const target = clock + ms;
        for (;;) {
          const due = [...tasks.entries()]
            .filter(([, task]) => task.at <= target)
            .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
          if (due === undefined) break;
          tasks.delete(due[0]);
          clock = due[1].at;
          due[1].fn();
        }
        clock = target;
      },
    };
  };

  const body = (): FieldValue => map({ text: leaf("a long body", "u_body", 10) });

  it("drops a log-applied map body after grace with no hold, leaving index and revision (#957)", () => {
    const clock = createManualClock();
    const replica = createReplica({
      residencyTtlMs: 1_000,
      timers: clock.timers,
      now: clock.now,
    });
    ingest(
      replica,
      put({
        actionId: "a_1",
        updateId: "u_1",
        entityId: "doc_1",
        model: "doc",
        ms: 10,
        fields: { body: body() },
      }),
      1,
    );
    const revision = replica.revision;
    const componentsBefore = replica.components("doc/body");
    const rowsBefore = replica.iterate("doc").map((row) => row.id);

    expect(componentsBefore).toEqual(["doc_1"]);
    expect(rowsBefore).toEqual(["doc_1"]);
    expect(replica.get("doc_1")?.data.fields.body).toBeDefined();
    expect(replica.stats().residency).toMatchObject({
      held: 0,
      inGrace: 1,
      resident: 1,
      timers: 1,
      byComponent: { "doc/body": { held: 0, inGrace: 1 } },
    });

    clock.advance(1_000);

    // The value left the composed view and the value cache; existence, the
    // carried set, the row index and the revision did not move.
    expect(replica.isComponentResident("doc_1", "doc/body")).toBe(false);
    expect(replica.get("doc_1")?.data.fields.body).toBeUndefined();
    expect(replica.components("doc/body")).toEqual(componentsBefore);
    expect(replica.iterate("doc").map((row) => row.id)).toEqual(rowsBefore);
    expect(replica.revision).toBe(revision);
    expect(replica.changesSince(revision)).toEqual([]);
    expect(replica.stats().residency).toMatchObject({
      held: 0,
      inGrace: 0,
      resident: 0,
      timers: 0,
      byComponent: {},
    });
  });

  it("takes an overlay hold on a removable value while its overlay is open and starts grace when it closes", () => {
    const clock = createManualClock();
    const replica = createReplica({
      residencyTtlMs: 1_000,
      timers: clock.timers,
      now: clock.now,
    });
    ingest(
      replica,
      put({
        actionId: "a_1",
        updateId: "u_1",
        entityId: "doc_1",
        model: "doc",
        ms: 10,
        fields: { title: leaf("Base", "u_title", 10), body: body() },
      }),
      1,
    );
    expect(replica.stats().residency).toMatchObject({ inGrace: 1, timers: 1 });

    replica.optimistic({
      id: "a_local",
      actor_id: "user_1",
      hlc: makeHlc(20),
      gsn: 0,
      updates: [
        {
          id: "u_local",
          subject_id: "doc_1",
          component: "doc/title",
          method: "merge",
          data: leaf("Local", "u_local", 20),
        },
      ],
    });
    expect(replica.stats().residency.byComponent["doc/body"]).toMatchObject({
      held: 1,
      inGrace: 0,
    });

    // The overlay hold, not a reader hold, keeps the map value resident while the overlay is open.
    clock.advance(5_000);
    expect(replica.isComponentResident("doc_1", "doc/body")).toBe(true);

    replica.discard("a_local");
    const revision = replica.revision;
    expect(replica.stats().residency.byComponent["doc/body"]).toMatchObject({
      held: 0,
      inGrace: 1,
    });
    clock.advance(1_000);

    expect(replica.isComponentResident("doc_1", "doc/body")).toBe(false);
    expect(replica.get("doc_1")?.data.fields.title).toEqual(leaf("Base", "u_title", 10));
    expect(replica.components("doc/body")).toEqual(["doc_1"]);
    expect(replica.revision).toBe(revision);
    expect(replica.changesSince(revision)).toEqual([]);
  });

  it("keeps an applied value under its row's overlay hold until the overlay closes", () => {
    const clock = createManualClock();
    const replica = createReplica({
      residencyTtlMs: 1_000,
      timers: clock.timers,
      now: clock.now,
    });
    ingest(
      replica,
      put({
        actionId: "a_1",
        updateId: "u_1",
        entityId: "doc_1",
        model: "doc",
        ms: 10,
        fields: { title: leaf("Base", "u_title", 10) },
      }),
      1,
    );
    replica.optimistic({
      id: "a_local",
      actor_id: "user_1",
      hlc: makeHlc(20),
      gsn: 0,
      updates: [
        {
          id: "u_local",
          subject_id: "doc_1",
          component: "doc/title",
          method: "merge",
          data: leaf("Local", "u_local", 20),
        },
      ],
    });
    ingest(
      replica,
      patch({
        actionId: "a_2",
        updateId: "u_2",
        entityId: "doc_1",
        model: "doc",
        gsn: 2,
        ms: 30,
        fields: { body: body() },
      }),
      2,
    );

    expect(replica.isComponentResident("doc_1", "doc/body")).toBe(true);
    expect(replica.stats().residency.byComponent["doc/body"]).toMatchObject({
      held: 1,
      inGrace: 0,
    });
    clock.advance(5_000);
    expect(replica.isComponentResident("doc_1", "doc/body")).toBe(true);

    replica.discard("a_local");
    const revision = replica.revision;
    expect(replica.stats().residency.byComponent["doc/body"]).toMatchObject({
      held: 0,
      inGrace: 1,
    });
    clock.advance(1_000);

    expect(replica.isComponentResident("doc_1", "doc/body")).toBe(false);
    expect(replica.get("doc_1")?.data.fields.title).toEqual(leaf("Base", "u_title", 10));
    expect(replica.components("doc/body")).toEqual(["doc_1"]);
    expect(replica.revision).toBe(revision);
    expect(replica.changesSince(revision)).toEqual([]);
  });
});

describe("replica: the row index owns the query lookups (#971)", () => {
  const storedDoc = (): Entity => ({
    id: "doc_1",
    model: "doc",
    data: {
      fields: {
        title: leaf("One", "u_title", 10),
        content: map({ run_1: leaf("body", "u_run", 10) }),
        link: {
          map: { author: { map: { wrote: { map: { user_1: leaf(true, "u_link", 10) } } } } },
        },
      },
    },
    exists: true,
    created_hlc: makeHlc(10),
    updated_hlc: makeHlc(10),
    deleted_hlc: null,
    last_gsn: 10,
  });

  it("leaves every index read unchanged through a value's install and expiry", async () => {
    vi.useFakeTimers();
    try {
      const reads: string[] = [];
      const replica = createReplica({
        residencyTtlMs: 1_000,
        readComponent: async (id, component) => {
          reads.push(`${id}:${component}`);
          return storedDoc();
        },
      });

      await replica.read("doc_1", ["doc/content"]);
      const revision = replica.revision;
      const components = () => ({
        content: replica.components("doc/content"),
        link: replica.components("ebb/link"),
        rows: replica.iterate("doc").map((row) => row.id),
        edges: replica.relationships({ as: "author", type: "wrote", targetId: "user_1" }),
      });
      const before = components();
      expect(replica.isComponentResident("doc_1", "doc/content")).toBe(true);

      await vi.advanceTimersByTimeAsync(1_000);

      // The map value left the cache; existence and every index read did not.
      expect(replica.isComponentResident("doc_1", "doc/content")).toBe(false);
      expect(replica.get("doc_1")?.data.fields.content).toBeUndefined();
      expect(components()).toEqual(before);
      expect(replica.revision).toBe(revision);
      expect(replica.changesSince(revision)).toEqual([]);

      await replica.read("doc_1", ["doc/content"]);
      expect(reads).toEqual(["doc_1:doc/content", "doc_1:doc/content"]);
      expect(replica.isComponentResident("doc_1", "doc/content")).toBe(true);
      expect(components()).toEqual(before);
      expect(replica.revision).toBe(revision);
    } finally {
      vi.useRealTimers();
    }
  });

  it("moves model, component, edge and membership lookups through one write path", () => {
    const replica = createReplica();
    // A component write before its create places a model-less placeholder.
    ingest(
      replica,
      patch({
        actionId: "a_patch",
        updateId: "u_patch",
        entityId: "doc_1",
        model: "doc",
        gsn: 1,
        ms: 10,
        fields: { title: leaf("One", "u_title", 10) },
      }),
      1,
    );
    expect(replica.get("doc_1")?.exists).toBe(false);
    expect(replica.iterate("doc").map((row) => row.id)).toEqual(["doc_1"]);

    // The create settles its model; the optimistic edge and membership reach
    // the lookups before any echo.
    ingest(
      replica,
      create({
        actionId: "a_create",
        updateId: "u_create",
        entityId: "doc_1",
        model: "doc",
        gsn: 2,
      }),
      2,
    );
    const local: Action = {
      id: "a_local",
      actor_id: "user_1",
      hlc: makeHlc(20),
      gsn: 0,
      updates: [
        {
          id: "u_local_link",
          subject_id: "doc_1",
          component: "ebb/link",
          method: "merge",
          data: {
            map: { author: { map: { wrote: { map: { user_1: leaf(true, "u_local", 20) } } } } },
          },
        },
      ],
    };
    replica.optimistic(local);
    expect(replica.relationships({ as: "author", type: "wrote", targetId: "user_1" })).toEqual([
      "doc_1",
    ]);
    replica.discard("a_local");
    expect(replica.relationships({ as: "author", type: "wrote", targetId: "user_1" })).toEqual([]);

    // A tombstone removes the row from the live relationship reads while its
    // components stay in the index.
    ingest(
      replica,
      {
        id: "a_delete",
        actor_id: "user_1",
        hlc: makeHlc(30),
        gsn: 3,
        updates: [{ id: "u_delete", subject_id: "doc_1", method: "delete", data: null }],
      },
      3,
    );
    expect(replica.components("doc/title")).toEqual(["doc_1"]);
    expect(replica.relationships({ as: "author", type: "wrote", targetId: "user_1" })).toEqual([]);
  });

  it("leaves an overlaid row's index reads unchanged when a value's grace ends", async () => {
    vi.useFakeTimers();
    try {
      const replica = createReplica({
        residencyTtlMs: 1_000,
        readComponent: async () => storedDoc(),
      });
      replica.optimistic({
        id: "a_local",
        actor_id: "user_1",
        hlc: makeHlc(20),
        gsn: 0,
        updates: [
          {
            id: "u_local",
            subject_id: "doc_1",
            component: "doc/title",
            method: "merge",
            data: leaf("Local", "u_local", 20),
          },
        ],
      });
      await replica.read("doc_1", ["doc/content"]);
      const revision = replica.revision;
      const reads = () => ({
        content: replica.components("doc/content"),
        rows: replica.iterate("doc").map((row) => row.id),
      });
      const before = reads();

      await vi.advanceTimersByTimeAsync(1_000);

      expect(reads()).toEqual(before);
      expect(replica.revision).toBe(revision);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("replica: a read returns every selected component or fails (#974)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const body = (): FieldValue => map({ text: leaf("a long body", "u_body", 10) });

  /** A row that carries a removable `doc/body` whose value left memory after grace. */
  const rowWithBodyGone = async (
    readComponent: ReplicaOptions["readComponent"],
  ): Promise<Replica> => {
    const replica = createReplica({ residencyTtlMs: 1_000, readComponent });
    ingest(
      replica,
      put({
        actionId: "a_1",
        updateId: "u_1",
        entityId: "doc_1",
        model: "doc",
        ms: 10,
        fields: { title: leaf("Title", "u_title", 10), body: body() },
      }),
      1,
    );
    await vi.advanceTimersByTimeAsync(1_000);
    expect(replica.isComponentResident("doc_1", "doc/body")).toBe(false);
    return replica;
  };

  it("resolves null for a row that does not exist", async () => {
    const replica = createReplica({ readComponent: async () => null });

    expect(await replica.read("missing_1", ["doc/body"])).toBeNull();
  });

  it("rejects naming the id and the carried component the store cannot supply", async () => {
    const replica = await rowWithBodyGone(async () => null);

    const failure = await replica.read("doc_1", ["doc/title", "doc/body"]).catch((e) => e);

    expect(failure).toBeInstanceOf(MissingComponentError);
    expect(failure).toMatchObject({
      name: "MissingComponentError",
      entityId: "doc_1",
      components: ["doc/body"],
    });
    expect(failure.message).toContain("doc_1");
    expect(failure.message).toContain("doc/body");
    expect(failure.message).not.toContain("doc/title");
  });

  it("returns the full row when every carried selected component arrives", async () => {
    const replica = await rowWithBodyGone(async () =>
      entity({
        id: "doc_1",
        model: "doc",
        data: { fields: { body: body() } },
        last_gsn: 1,
      }),
    );

    const row = await replica.read("doc_1", ["doc/title", "doc/body"]);

    expect(row?.data.fields).toEqual({ title: leaf("Title", "u_title", 10), body: body() });
  });

  it("resolves without a selected component the row does not carry", async () => {
    const replica = await rowWithBodyGone(async () => null);

    const row = await replica.read("doc_1", ["doc/title", "doc/appendix"]);

    expect(row?.data.fields).toEqual({ title: leaf("Title", "u_title", 10) });
  });

  it("rejects a hold the same way and leaves no hold behind", async () => {
    const replica = await rowWithBodyGone(async () => null);

    const failure = await replica.hold("doc_1", ["doc/title", "doc/body"]).catch((e) => e);

    expect(failure).toBeInstanceOf(MissingComponentError);
    expect(failure).toMatchObject({ entityId: "doc_1", components: ["doc/body"] });
    expect(replica.stats().residency.held).toBe(0);
  });
});

describe("replica: a write to a value not in memory (#976)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const docPut = (body: FieldValue, ms = 10): Action =>
    put({
      actionId: `a_doc_${ms}`,
      updateId: `u_doc_${ms}`,
      entityId: "doc_1",
      model: "document",
      gsn: 1,
      ms,
      fields: {
        title: leaf("Doc", "u_doc_title", ms),
        body,
      },
    });

  const mergeBody = (
    entries: Record<string, FieldValue>,
    ms = 40,
    gsn = 2,
    actionId = "a_merge",
    updateId = "u_merge",
  ): Action =>
    patch({
      actionId,
      updateId,
      entityId: "doc_1",
      model: "document",
      gsn,
      ms,
      fields: { body: map(entries) },
    });

  const replaceBodyWithLeaf = (value: string, ms = 40, gsn = 2): Action => ({
    id: "a_replace_body",
    actor_id: "user_1",
    hlc: makeHlc(ms),
    gsn,
    updates: [
      {
        id: "u_replace_body",
        subject_id: "doc_1",
        component: componentName("document", "body"),
        method: "replace",
        data: leaf(value, "u_replace_body", ms),
      },
    ],
  });

  interface Twins {
    readonly store: Replica;
    readonly resident: Replica;
    readonly cold: Replica;
  }

  /**
   * The same initial log into an oracle store, a resident twin (expiry
   * disabled) and a cold twin whose removable body has left memory. The store
   * keeps the complete body every read must answer with.
   */
  const openTwins = async (initial: Action): Promise<Twins> => {
    const store = createReplica({ residencyTtlMs: 0 });
    const readComponent: ReplicaOptions["readComponent"] = async (id) => store.get(id) ?? null;
    const resident = createReplica({ residencyTtlMs: 0, readComponent });
    const cold = createReplica({ residencyTtlMs: 1_000, readComponent });
    ingest(store, initial, 1);
    ingest(resident, initial, 1);
    ingest(cold, initial, 1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(cold.isComponentResident("doc_1", "document/body")).toBe(false);
    return { store, resident, cold };
  };

  const applyToTwins = (twins: Twins, action: Action, position: number): void => {
    ingest(twins.store, action, position);
    ingest(twins.resident, action, position);
    ingest(twins.cold, action, position);
  };

  const loadBody = async (replica: Replica): Promise<void> => {
    await replica.read("doc_1", ["document/body"]);
    expect(replica.isComponentResident("doc_1", "document/body")).toBe(true);
  };

  const bodyOf = (replica: Replica): FieldValue | undefined =>
    replica.get("doc_1")?.data.fields.body;

  const expectTwinsAgree = (
    resident: Replica,
    cold: Replica,
    from: { readonly resident: number; readonly cold: number } = { resident: 0, cold: 0 },
    component = "document/body",
  ): void => {
    expect(cold.toRecord().entries).toEqual(resident.toRecord().entries);
    expect(cold.get("doc_1")).toEqual(resident.get("doc_1"));
    expect(cold.components(component)).toEqual(resident.components(component));
    const residentChanges = resident.changesSince(from.resident);
    const coldChanges = cold.changesSince(from.cold);
    expect(coldChanges).toHaveLength(residentChanges.length);
    for (const [index, expected] of residentChanges.entries()) {
      const actual = coldChanges[index];
      expect(actual.kind).toBe(expected.kind);
      expect(actual.id).toBe(expected.id);
      expect(actual.deleted).toBe(expected.deleted);
      expect(actual.delta).toEqual(expected.delta);
      if (expected.kind === "content" && actual.kind === "content") {
        for (const component of expected.components) {
          expect(actual.components).toContain(component);
        }
      } else if (expected.kind === "membership" && actual.kind === "membership") {
        expect(actual.membership).toBe(expected.membership);
        expect(actual.models).toEqual(expected.models);
      }
    }
  };

  it("defers a disjoint-key merge until the value loads", async () => {
    const twins = await openTwins(
      docPut(map({ a: leaf("a", "u_a", 10), b: leaf("b", "u_b", 10) })),
    );
    const from = { resident: twins.resident.revision, cold: twins.cold.revision };

    applyToTwins(twins, mergeBody({ c: leaf("c", "u_c", 40) }), 2);

    expect(twins.cold.get("doc_1")?.updated_hlc).toBe(makeHlc(40));
    expect(twins.cold.isComponentResident("doc_1", "document/body")).toBe(false);
    expect(twins.cold.get("doc_1")?.data.fields.body).toBeUndefined();
    expect(twins.cold.components("document/body")).toEqual(["doc_1"]);
    expect(twins.cold.changesSince(from.cold)).toHaveLength(1);
    expect(twins.cold.changesSince(from.cold)[0]).toMatchObject({
      kind: "content",
      components: ["document/body"],
    });

    await loadBody(twins.cold);
    expect(twins.cold.get("doc_1")?.data.fields.body).toEqual(
      map({
        a: leaf("a", "u_a", 10),
        b: leaf("b", "u_b", 10),
        c: leaf("c", "u_c", 40),
      }),
    );
    expectTwinsAgree(twins.resident, twins.cold, from);
  });

  it("does not journal or load a merge whose leaf loses on LWW", async () => {
    const winner = leaf("new", "u_a", 50);
    const twins = await openTwins(docPut(map({ a: winner }), 50));
    const from = { resident: twins.resident.revision, cold: twins.cold.revision };

    applyToTwins(twins, mergeBody({ a: leaf("old", "u_a_old", 30) }, 30), 2);

    expect(twins.resident.revision).toBe(from.resident);
    expect(twins.cold.revision).toBe(from.cold);
    expect(twins.cold.get("doc_1")?.updated_hlc).toBe(makeHlc(50));
    expect(twins.cold.isComponentResident("doc_1", "document/body")).toBe(false);

    await loadBody(twins.cold);
    expect(twins.cold.get("doc_1")?.data.fields.body).toEqual(map({ a: winner }));
    expectTwinsAgree(twins.resident, twins.cold, from);
  });

  it("loads a leaf replace over a map into the entry's resident fields", async () => {
    const twins = await openTwins(docPut(map({ a: leaf("a", "u_a", 10) })));
    const from = { resident: twins.resident.revision, cold: twins.cold.revision };

    applyToTwins(twins, replaceBodyWithLeaf("plain", 40), 2);

    expect(twins.cold.isComponentResident("doc_1", "document/body")).toBe(false);
    await loadBody(twins.cold);
    expect(twins.cold.get("doc_1")?.data.fields.body).toEqual(leaf("plain", "u_replace_body", 40));
    expect(twins.cold.iterate("document")[0]?.data.fields.body).toEqual(
      leaf("plain", "u_replace_body", 40),
    );
    expectTwinsAgree(twins.resident, twins.cold, from);
  });

  it("keeps a loaded leaf in the base under an optimistic overlay", async () => {
    const twins = await openTwins(docPut(map({ a: leaf("a", "u_a", 10) })));
    applyToTwins(twins, replaceBodyWithLeaf("plain", 40), 2);
    const local = patch({
      actionId: "a_local",
      updateId: "u_local_title",
      entityId: "doc_1",
      model: "document",
      gsn: 0,
      ms: 50,
      fields: { title: leaf("Local", "u_local_title", 50) },
    });

    twins.cold.optimistic(local);
    await loadBody(twins.cold);
    expect(twins.cold.base("doc_1")?.data.fields.body).toEqual(leaf("plain", "u_replace_body", 40));
    expect(twins.cold.toRecord().entries.find((entry) => entry.id === "doc_1")?.fields).toEqual({
      title: leaf("Doc", "u_doc_title", 10),
      body: leaf("plain", "u_replace_body", 40),
    });

    twins.cold.discard(local.id);
    expect(twins.cold.get("doc_1")?.data.fields.body).toEqual(leaf("plain", "u_replace_body", 40));
    expect(twins.cold.base("doc_1")?.data.fields.body).toEqual(leaf("plain", "u_replace_body", 40));
    expectTwinsAgree(twins.resident, twins.cold, {
      resident: twins.resident.revision,
      cold: twins.cold.revision,
    });
  });

  it("drops a deferred component and makes a later write fresh", async () => {
    const twins = await openTwins(
      docPut(map({ a: leaf("a", "u_a", 10), b: leaf("b", "u_b", 10) })),
    );
    const from = { resident: twins.resident.revision, cold: twins.cold.revision };

    applyToTwins(
      twins,
      drop({
        actionId: "a_drop",
        updateId: "u_drop",
        entityId: "doc_1",
        model: "document",
        gsn: 2,
        ms: 40,
        fields: { body: leaf(null, "u_drop", 40) },
      }),
      2,
    );
    expect(twins.cold.components("document/body")).toEqual([]);
    expect(twins.cold.componentVersion("doc_1", "document/body")).toBeUndefined();

    applyToTwins(twins, mergeBody({ c: leaf("c", "u_c", 60) }, 60, 3, "a_rewrite", "u_rewrite"), 3);
    expect(twins.cold.isComponentResident("doc_1", "document/body")).toBe(true);
    expect(twins.cold.get("doc_1")?.data.fields.body).toEqual(map({ c: leaf("c", "u_c", 60) }));
    expectTwinsAgree(twins.resident, twins.cold, from);
  });

  it("keeps a deferred merge when the row is deleted before the value loads", async () => {
    const twins = await openTwins(
      docPut(map({ a: leaf("a", "u_a", 10), b: leaf("b", "u_b", 10) })),
    );
    const from = { resident: twins.resident.revision, cold: twins.cold.revision };

    applyToTwins(twins, mergeBody({ c: leaf("c", "u_c", 40) }), 2);
    applyToTwins(
      twins,
      remove({
        actionId: "a_remove",
        updateId: "u_remove",
        entityId: "doc_1",
        gsn: 3,
        ms: 50,
      }),
      3,
    );

    expect(twins.cold.get("doc_1")?.deleted_hlc).toBe(makeHlc(50));
    expect(twins.cold.isComponentResident("doc_1", "document/body")).toBe(false);
    expect(twins.cold.components("document/body")).toEqual(["doc_1"]);

    await loadBody(twins.cold);
    expect(twins.cold.get("doc_1")?.deleted_hlc).toBe(makeHlc(50));
    expect(twins.cold.get("doc_1")?.data.fields.body).toEqual(
      map({
        a: leaf("a", "u_a", 10),
        b: leaf("b", "u_b", 10),
        c: leaf("c", "u_c", 40),
      }),
    );
    expectTwinsAgree(twins.resident, twins.cold, from);
  });

  it("resurrects a deleted row on a deferred merge and loads the merged body", async () => {
    const twins = await openTwins(
      docPut(map({ a: leaf("a", "u_a", 10), b: leaf("b", "u_b", 10) })),
    );
    const from = { resident: twins.resident.revision, cold: twins.cold.revision };

    applyToTwins(
      twins,
      remove({
        actionId: "a_remove",
        updateId: "u_remove",
        entityId: "doc_1",
        gsn: 2,
        ms: 40,
      }),
      2,
    );
    applyToTwins(
      twins,
      mergeBody({ c: leaf("c", "u_c", 50) }, 50, 3, "a_resurrect", "u_resurrect"),
      3,
    );

    expect(twins.cold.get("doc_1")?.deleted_hlc).toBeNull();
    expect(twins.cold.get("doc_1")?.updated_hlc).toBe(makeHlc(50));
    expect(twins.cold.isComponentResident("doc_1", "document/body")).toBe(false);

    await loadBody(twins.cold);
    expect(twins.cold.get("doc_1")?.data.fields.body).toEqual(
      map({
        a: leaf("a", "u_a", 10),
        b: leaf("b", "u_b", 10),
        c: leaf("c", "u_c", 50),
      }),
    );
    expectTwinsAgree(twins.resident, twins.cold, from);
  });

  it("defers a merge into a placeholder until the value loads, then adopts the create", async () => {
    const store = createReplica({ residencyTtlMs: 0 });
    const readComponent: ReplicaOptions["readComponent"] = async (id) => store.get(id) ?? null;
    const resident = createReplica({ residencyTtlMs: 0, readComponent });
    const cold = createReplica({ residencyTtlMs: 1_000, readComponent });

    const first = mergeBody({ a: leaf("a", "u_a", 10) }, 10, 1, "a_first", "u_first");
    ingest(store, first, 1);
    ingest(resident, first, 1);
    cold.load(resident.toRecord());
    const from = { resident: resident.revision, cold: cold.revision };

    const second = mergeBody({ b: leaf("b", "u_b", 20) }, 20, 2, "a_second", "u_second");
    ingest(store, second, 2);
    ingest(resident, second, 2);
    ingest(cold, second, 2);

    expect(cold.get("doc_1")?.exists).toBe(false);
    expect(cold.isComponentResident("doc_1", "document/body")).toBe(false);

    const created = create({
      actionId: "a_create",
      updateId: "u_create",
      entityId: "doc_1",
      model: "document",
      gsn: 3,
      ms: 30,
    });
    ingest(store, created, 3);
    ingest(resident, created, 3);
    ingest(cold, created, 3);

    expect(cold.get("doc_1")).toMatchObject({ exists: true, created_hlc: makeHlc(30) });
    expect(cold.isComponentResident("doc_1", "document/body")).toBe(false);

    await loadBody(cold);
    expect(cold.get("doc_1")?.data.fields.body).toEqual(
      map({ a: leaf("a", "u_a", 10), b: leaf("b", "u_b", 20) }),
    );
    expectTwinsAgree(resident, cold, from);
  });

  it("defers a merge naming the old model after a create renames the row", async () => {
    const store = createReplica({ residencyTtlMs: 0 });
    const readComponent: ReplicaOptions["readComponent"] = async (id) => store.get(id) ?? null;
    const resident = createReplica({ residencyTtlMs: 0, readComponent });
    const cold = createReplica({ residencyTtlMs: 1_000, readComponent });

    const first = patch({
      actionId: "a_first",
      updateId: "u_first",
      entityId: "doc_1",
      model: "note",
      gsn: 1,
      ms: 10,
      fields: { body: map({ a: leaf("a", "u_a", 10) }) },
    });
    ingest(store, first, 1);
    ingest(resident, first, 1);
    ingest(cold, first, 1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(cold.isComponentResident("doc_1", "note/body")).toBe(false);

    const renamed = create({
      actionId: "a_create",
      updateId: "u_create",
      entityId: "doc_1",
      model: "todo",
      gsn: 2,
      ms: 20,
    });
    ingest(store, renamed, 2);
    ingest(resident, renamed, 2);
    ingest(cold, renamed, 2);
    expect(cold.get("doc_1")).toMatchObject({ model: "todo", exists: true });
    expect(cold.components("todo/body")).toEqual(["doc_1"]);
    expect(cold.isComponentResident("doc_1", "todo/body")).toBe(false);

    const from = { resident: resident.revision, cold: cold.revision };
    const stale = patch({
      actionId: "a_stale",
      updateId: "u_stale",
      entityId: "doc_1",
      model: "note",
      gsn: 3,
      ms: 30,
      fields: { body: map({ c: leaf("c", "u_c", 30) }) },
    });
    ingest(store, stale, 3);
    ingest(resident, stale, 3);
    ingest(cold, stale, 3);

    expect(cold.isComponentResident("doc_1", "todo/body")).toBe(false);
    expect(cold.get("doc_1")?.data.fields.body).toBeUndefined();
    expect(cold.changesSince(from.cold)[0]).toMatchObject({
      kind: "content",
      components: ["todo/body"],
    });

    await cold.read("doc_1", ["todo/body"]);
    expect(cold.isComponentResident("doc_1", "todo/body")).toBe(true);
    expect(cold.get("doc_1")?.data.fields.body).toEqual(
      map({ a: leaf("a", "u_a", 10), c: leaf("c", "u_c", 30) }),
    );
    expectTwinsAgree(resident, cold, from, "todo/body");
  });

  it("evicts a row whose deferred value never arrived", async () => {
    const twins = await openTwins(docPut(map({ a: leaf("a", "u_a", 10) })));

    applyToTwins(twins, mergeBody({ b: leaf("b", "u_b", 40) }), 2);
    twins.cold.evict(["doc_1"]);

    expect(twins.cold.get("doc_1")).toBeUndefined();
    expect(twins.cold.components("document/body")).toEqual([]);

    const fresh = mergeBody({ c: leaf("c", "u_c", 60) }, 60, 3, "a_fresh", "u_fresh");
    ingest(twins.cold, fresh, 3);
    expect(twins.cold.get("doc_1")?.exists).toBe(false);
    expect(twins.cold.get("doc_1")?.data.fields.body).toEqual(map({ c: leaf("c", "u_c", 60) }));
  });

  it("load replaces a row whose deferred value never arrived", async () => {
    const twins = await openTwins(docPut(map({ a: leaf("a", "u_a", 10) })));

    applyToTwins(twins, mergeBody({ b: leaf("b", "u_b", 40) }), 2);
    twins.cold.load(twins.resident.toRecord());

    expect(twins.cold.isComponentResident("doc_1", "document/body")).toBe(false);
    expect(twins.cold.components("document/body")).toEqual(["doc_1"]);

    await loadBody(twins.cold);
    expect(twins.cold.get("doc_1")?.data.fields.body).toEqual(
      map({ a: leaf("a", "u_a", 10), b: leaf("b", "u_b", 40) }),
    );
    expectTwinsAgree(twins.resident, twins.cold, {
      resident: twins.resident.revision,
      cold: twins.cold.revision,
    });
  });

  it("defers across two grace cycles", async () => {
    const twins = await openTwins(docPut(map({ a: leaf("a", "u_a", 10) })));
    const from = { resident: twins.resident.revision, cold: twins.cold.revision };

    applyToTwins(twins, mergeBody({ b: leaf("b", "u_b", 20) }, 20, 2), 2);
    expect(twins.cold.isComponentResident("doc_1", "document/body")).toBe(false);
    await loadBody(twins.cold);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(twins.cold.isComponentResident("doc_1", "document/body")).toBe(false);

    applyToTwins(twins, mergeBody({ c: leaf("c", "u_c", 30) }, 30, 3, "a_merge2", "u_merge2"), 3);
    expect(twins.cold.isComponentResident("doc_1", "document/body")).toBe(false);
    await loadBody(twins.cold);
    expect(twins.cold.get("doc_1")?.data.fields.body).toEqual(
      map({
        a: leaf("a", "u_a", 10),
        b: leaf("b", "u_b", 20),
        c: leaf("c", "u_c", 30),
      }),
    );
    expectTwinsAgree(twins.resident, twins.cold, from);
  });

  it("defers a write that lands behind a cold read", async () => {
    const store = createReplica({ residencyTtlMs: 0 });
    const resident = createReplica({ residencyTtlMs: 0 });
    let releaseFirstRead: (row: Entity | null) => void = () => {};
    let reads = 0;
    const readComponent: ReplicaOptions["readComponent"] = (id) => {
      reads += 1;
      if (reads === 1) {
        return new Promise<Entity | null>((resolve) => {
          releaseFirstRead = resolve;
        });
      }
      return Promise.resolve(store.get(id) ?? null);
    };
    const cold = createReplica({ residencyTtlMs: 1_000, readComponent });
    const initial = docPut(map({ a: leaf("a", "u_a", 10) }));
    ingest(store, initial, 1);
    ingest(resident, initial, 1);
    ingest(cold, initial, 1);
    await vi.advanceTimersByTimeAsync(1_000);
    const from = { resident: resident.revision, cold: cold.revision };

    const pendingRead = cold.read("doc_1", ["document/body"]);
    const merge = mergeBody({ b: leaf("b", "u_b", 40) });
    ingest(store, merge, 2);
    ingest(resident, merge, 2);
    ingest(cold, merge, 2);

    releaseFirstRead(null);
    await expect(pendingRead).rejects.toBeInstanceOf(MissingComponentError);

    expect(bodyOf(cold)).toBeUndefined();
    expect(cold.isComponentResident("doc_1", "document/body")).toBe(false);
    expect(cold.components("document/body")).toEqual(["doc_1"]);
    expect(cold.get("doc_1")?.updated_hlc).toBe(makeHlc(40));

    await loadBody(cold);
    expect(bodyOf(cold)).toEqual(map({ a: leaf("a", "u_a", 10), b: leaf("b", "u_b", 40) }));
    expectTwinsAgree(resident, cold, from);
  });

  it("does not apply an optimistic write over an absent value, so the mirror guard is not fooled", async () => {
    const twins = await openTwins(
      docPut(map({ a: leaf("a", "u_a", 10), b: leaf("b", "u_b", 10) })),
    );
    const from = { resident: twins.resident.revision, cold: twins.cold.revision };
    const local = mergeBody({ c: leaf("c", "u_c", 40) }, 40, 0, "a_local", "u_local");

    twins.cold.optimistic(local);

    expect(twins.cold.get("doc_1")?.updated_hlc).toBe(makeHlc(40));
    expect(twins.cold.isComponentResident("doc_1", "document/body")).toBe(false);
    expect(twins.cold.get("doc_1")?.data.fields.body).toBeUndefined();
    const storeRow = twins.store.get("doc_1");
    expect(storeRow).toBeDefined();
    expect(twins.cold.fullyResident(storeRow!)).toBe(false);
    expect(twins.cold.changesSince(from.cold)[0]).toMatchObject({
      kind: "content",
      components: ["document/body"],
    });

    ingest(twins.store, local, 2);
    ingest(twins.resident, local, 2);
    ingest(twins.cold, local, 2);
    expect(twins.cold.isComponentResident("doc_1", "document/body")).toBe(false);

    await loadBody(twins.cold);
    expect(twins.cold.get("doc_1")?.data.fields.body).toEqual(
      map({
        a: leaf("a", "u_a", 10),
        b: leaf("b", "u_b", 10),
        c: leaf("c", "u_c", 40),
      }),
    );
    expectTwinsAgree(twins.resident, twins.cold, from);
  });
});
