import { deepStrictEqual } from "node:assert";
import { describe, expect, it } from "vitest";
import {
  componentName,
  isFieldMap,
  makeHlc,
  type Action,
  type Entity,
  type FieldValue,
  type Update,
} from "@ebbjs/core";

import { applyUpdate } from "../internal/materialize";
import { createMemoryAdapter } from "../memory/memory-adapter";
import type { StorageAdapter } from "../types/storage-adapter";
import { createReplica } from "./replica";
import type { Replica } from "./types";

/**
 * Dual-run oracle for the replica: drive the memory adapter and a replica in
 * lockstep and assert the replica's composed reads equal a fresh delivery-order
 * fold of the log, and that the durable store's row equals the replica's
 * composed row. Delivery order is the log's append order, which is also how
 * the eager store folds each Action's Updates.
 */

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
  readonly type?: string;
  readonly gsn?: number;
  readonly ms?: number;
  readonly fields: Record<string, FieldValue>;
}

/** One component Update per fixture field; a keyed component always merges. */
const componentUpdates = (spec: WriteSpec, method: "merge" | "replace"): Update[] =>
  Object.entries(spec.fields).map(([field, value]) => ({
    id: `${spec.updateId}_${field}`,
    subject_id: spec.entityId ?? "e_1",
    component: componentName(spec.type ?? "todo", field),
    method: isFieldMap(value) ? "merge" : method,
    data: value,
  }));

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
        model: spec.type ?? "todo",
        method: "create",
        hlc,
        data: null,
      },
      ...componentUpdates(spec, "replace"),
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
    component: componentName(spec.type ?? "todo", field),
    method: "drop" as const,
    data: null,
  })),
});

const openRun = () => {
  const adapter = createMemoryAdapter();
  const replica = createReplica();
  const durable = async (write: Action) => {
    const entry = await adapter.actions.append(write);
    replica.ingest(entry.action, entry.added, entry.position);
    return entry;
  };
  return { adapter, replica, durable };
};

const sorted = (rows: readonly Entity[]): readonly Entity[] =>
  [...rows].sort((a, b) => a.id.localeCompare(b.id));

/** A fresh delivery-order fold of the durable log, one row per subject. */
const foldLog = async (adapter: StorageAdapter): Promise<readonly Entity[]> => {
  const rows = new Map<string, Entity>();
  for (const entry of await adapter.actions.readTail(0)) {
    for (const update of entry.added) {
      const id = update.subject_id;
      const next = applyUpdate(
        rows.get(id) ?? null,
        update,
        entry.action.gsn,
        entry.action.hlc ?? "",
      );
      if (next === null) rows.delete(id);
      else rows.set(id, next);
    }
  }
  return [...rows.values()].sort((left, right) => left.id.localeCompare(right.id));
};

/**
 * The replica matches a fresh fold of the log, and the durable store matches
 * the replica's composed row.
 */
const equivalent = async (
  replica: Replica,
  adapter: StorageAdapter,
  id: string,
  type: string,
): Promise<void> => {
  const folded = await foldLog(adapter);
  const actual = replica.get(id);
  const expected = folded.find((row) => row.id === id);
  deepStrictEqual(actual, expected, `get(${id})`);

  const stored = (await adapter.entities.get(id)) ?? undefined;
  deepStrictEqual(stored, actual, `store get(${id})`);

  const actualRows = sorted(replica.iterate(type));
  // `iterate` answers from the row index: a map-shaped user component is named
  // on the row but its value lives in the cache, never in the index.
  const expectedRows = sorted(folded.filter((row) => row.model === type)).map((row) => ({
    ...row,
    data: {
      fields: Object.fromEntries(
        Object.entries(row.data.fields).filter(([, value]) => !isFieldMap(value)),
      ),
    },
  }));
  deepStrictEqual(actualRows, expectedRows, `iterate(${type})`);
};

describe("replica/memory dual-run", () => {
  it("matches for a put", async () => {
    const { adapter, replica, durable } = openRun();
    await durable(
      put({
        actionId: "a_1",
        updateId: "u_1",
        gsn: 1,
        ms: 10,
        fields: { title: leaf("Hello", "u_1", 10) },
      }),
    );
    await equivalent(replica, adapter, "e_1", "todo");
  });

  it("matches across higher- and lower-HLC patches", async () => {
    const { adapter, replica, durable } = openRun();
    await durable(
      put({
        actionId: "a_1",
        updateId: "u_1",
        gsn: 1,
        ms: 20,
        fields: { title: leaf("Hello", "u_1", 20) },
      }),
    );
    await equivalent(replica, adapter, "e_1", "todo");

    await durable(
      patch({
        actionId: "a_2",
        updateId: "u_2",
        gsn: 2,
        ms: 30,
        fields: { title: leaf("Updated", "u_2", 30) },
      }),
    );
    await equivalent(replica, adapter, "e_1", "todo");

    await durable(
      patch({
        actionId: "a_3",
        updateId: "u_3",
        gsn: 3,
        ms: 10,
        fields: { title: leaf("Older", "u_3", 10) },
      }),
    );
    await equivalent(replica, adapter, "e_1", "todo");
  });

  it("matches on an equal-HLC update_id tiebreak (win and lose)", async () => {
    const { adapter, replica, durable } = openRun();
    await durable(
      put({
        actionId: "a_seed",
        updateId: "u_seed",
        gsn: 1,
        ms: 50,
        fields: { title: leaf("Seed", "u_seed", 50) },
      }),
    );
    await equivalent(replica, adapter, "e_1", "todo");

    await durable(
      patch({
        actionId: "a_lose",
        updateId: "u_lose",
        gsn: 2,
        ms: 50,
        fields: { title: leaf("Loser", "u_aaa", 50) },
      }),
    );
    await equivalent(replica, adapter, "e_1", "todo");

    await durable(
      patch({
        actionId: "a_win",
        updateId: "u_win",
        gsn: 3,
        ms: 50,
        fields: { title: leaf("Winner", "u_zzz", 50) },
      }),
    );
    await equivalent(replica, adapter, "e_1", "todo");
  });

  it("matches on a map union", async () => {
    const { adapter, replica, durable } = openRun();
    await durable(
      put({
        actionId: "a_1",
        updateId: "u_a",
        gsn: 1,
        ms: 10,
        fields: { content: map({ a: leaf(1, "u_a", 10) }) },
      }),
    );
    await durable(
      patch({
        actionId: "a_2",
        updateId: "u_b",
        gsn: 2,
        ms: 20,
        fields: { content: map({ b: leaf(2, "u_b", 20) }) },
      }),
    );
    await equivalent(replica, adapter, "e_1", "todo");
  });

  it("matches on a delete tombstone and a read of the deleted entity", async () => {
    const { adapter, replica, durable } = openRun();
    await durable(
      put({
        actionId: "a_1",
        updateId: "u_1",
        gsn: 1,
        ms: 20,
        fields: { title: leaf("Hello", "u_1", 20) },
      }),
    );
    await durable(remove({ actionId: "a_2", updateId: "u_2", gsn: 2, ms: 30 }));
    await equivalent(replica, adapter, "e_1", "todo");
  });

  it("matches across a type change", async () => {
    const { adapter, replica, durable } = openRun();
    await durable(
      put({
        actionId: "a_1",
        updateId: "u_1",
        gsn: 1,
        ms: 10,
        fields: { title: leaf("Todo", "u_1", 10) },
      }),
    );
    await equivalent(replica, adapter, "e_1", "todo");

    await durable(
      put({
        actionId: "a_2",
        updateId: "u_2",
        gsn: 2,
        type: "note",
        ms: 20,
        fields: { title: leaf("Note", "u_2", 20) },
      }),
    );
    await equivalent(replica, adapter, "e_1", "note");
    await equivalent(replica, adapter, "e_1", "todo");
  });

  it("matches on a gsn-0 backfill put", async () => {
    const { adapter, replica, durable } = openRun();
    await durable(
      put({
        actionId: "a_backfill",
        updateId: "u_backfill",
        gsn: 0,
        ms: 10,
        fields: { title: leaf("Fetched", "u_backfill", 10) },
      }),
    );
    await equivalent(replica, adapter, "e_1", "todo");
  });

  it("matches when a patch arrives before its backfilled base", async () => {
    const { adapter, replica, durable } = openRun();
    await durable(
      patch({
        actionId: "a_patch",
        updateId: "u_patch",
        gsn: 5,
        ms: 50,
        fields: { title: leaf("Patched", "u_patch", 50) },
      }),
    );
    await equivalent(replica, adapter, "e_1", "todo");

    await durable(
      put({
        actionId: "a_backfill",
        updateId: "u_base",
        gsn: 3,
        ms: 30,
        fields: { title: leaf("Fetched", "u_base", 30) },
      }),
    );
    await equivalent(replica, adapter, "e_1", "todo");
  });

  it("carries an out-of-order drop across a toRecord()/load() cycle", async () => {
    const { adapter, replica, durable } = openRun();
    await durable(
      drop({
        actionId: "a_drop",
        updateId: "u_drop",
        // Newer than the base's gsn but delivered before it: a delivery-order
        // fold drops nothing on the absent row, so the later base wins.
        gsn: 5,
        ms: 50,
        fields: { title: leaf("Dropped", "u_drop", 50) },
      }),
    );
    await equivalent(replica, adapter, "e_1", "todo");

    const record = replica.toRecord();
    expect(record.position).toBe(1);

    const hydrated = createReplica();
    hydrated.load(record);
    for (const entry of await adapter.actions.readTail(record.position)) {
      hydrated.ingest(entry.action, entry.added, entry.position);
    }
    await equivalent(hydrated, adapter, "e_1", "todo");

    const entry = await durable(
      put({
        actionId: "a_backfill",
        updateId: "u_base",
        gsn: 3,
        ms: 30,
        fields: { title: leaf("Fetched", "u_base", 30) },
      }),
    );
    hydrated.ingest(entry.action, entry.added, entry.position);
    await equivalent(replica, adapter, "e_1", "todo");
    await equivalent(hydrated, adapter, "e_1", "todo");
  });

  it("applies a #473 per-group delivery once", async () => {
    const { adapter, replica, durable } = openRun();
    const first = put({
      actionId: "a_multi",
      updateId: "u_1",
      gsn: 1,
      ms: 10,
      fields: { title: leaf("Hello", "u_1", 10) },
    });
    const second = patch({
      actionId: "a_multi",
      updateId: "u_2",
      gsn: 1,
      ms: 20,
      fields: { title: leaf("Updated", "u_2", 20) },
    });

    await durable(first);
    await equivalent(replica, adapter, "e_1", "todo");

    const entry = await durable(second);
    expect(entry.added).toEqual([second.updates[0]]);
    await equivalent(replica, adapter, "e_1", "todo");
  });

  it("dedups a #473 re-delivery so a newer patch survives", async () => {
    const { adapter, replica, durable } = openRun();
    const backfill = put({
      actionId: "a_base",
      updateId: "u_base",
      gsn: 1,
      ms: 10,
      fields: { title: leaf("Base", "u_base", 10) },
    });
    const newer = patch({
      actionId: "a_patch",
      updateId: "u_patch",
      gsn: 2,
      ms: 20,
      fields: { title: leaf("Newer", "u_patch", 20) },
    });

    await durable(backfill);
    await durable(newer);
    await equivalent(replica, adapter, "e_1", "todo");

    const redelivery = await durable(backfill);
    expect(redelivery.added).toEqual([]);
    await equivalent(replica, adapter, "e_1", "todo");
  });
});
