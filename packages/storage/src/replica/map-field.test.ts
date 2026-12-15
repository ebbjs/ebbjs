import { describe, expect, it } from "vitest";
import {
  componentName,
  ebbComponent,
  makeHlc,
  type Action,
  type Entity,
  type FieldValue,
  type Update,
} from "@ebbjs/core";

import { MAP_FIELD_FLIP_POINT, isShardedMapField } from "../internal/map-field";
import { createReplica } from "./replica";

const leaf = (value: unknown, ms = 1, updateId = `u_${ms}`): FieldValue => ({
  value,
  update_id: updateId,
  hlc: makeHlc(ms),
});

/** An N-run content map, one leaf per run. */
const content = (n: number): Record<string, FieldValue> =>
  Object.fromEntries(Array.from({ length: n }, (_, i) => [`run_${i}`, leaf(`v${i}`, 1, `u_${i}`)]));

const updates = (
  fields: Record<string, FieldValue>,
  method: "merge" | "replace",
  gsn: number,
): Update[] =>
  Object.entries(fields).map(([field, value]) => ({
    id: `upd_${gsn}_${field}`,
    subject_id: "doc_1",
    component: componentName("doc", field),
    method,
    data: value,
  }));

const action = (updatesFor: readonly Update[], gsn: number, ms: number): Action => ({
  id: `act_${gsn}`,
  actor_id: "user_1",
  hlc: makeHlc(ms),
  gsn,
  updates: [...updatesFor],
});

const putDoc = (n: number): Action =>
  action(
    [
      ...updates({ title: leaf("Doc") }, "replace", 1),
      ...updates({ content: { map: content(n) } }, "merge", 1),
    ],
    1,
    1,
  );

const patchRun = (key: string, value: string, gsn: number, ms: number): Action =>
  action(updates({ content: { map: { [key]: leaf(value, ms) } } }, "merge", gsn), gsn, ms);

const contentOf = (entity: Entity | undefined): FieldValue | undefined =>
  entity?.data.fields.content;

/**
 * A wide keyed value on an `ebb/*` component. ADR 0007 keeps an `ebb/*` value
 * resident however large it is, so the record does carry it — over the flip
 * point the replica holds it in the sharded container, which is the resident
 * layout `toRecord` must flatten and `load` must adopt back. A large user
 * component would be removable and its value absent from the record, so the
 * platform components are the ones that exercise this boundary.
 */
const grant = (map_: Record<string, FieldValue>, gsn: number): Update => ({
  id: `upd_grant_${gsn}`,
  subject_id: "grant_1",
  component: ebbComponent("grant"),
  method: "merge",
  data: { map: map_ },
});

const putGrant = (n: number): Action => ({
  id: "act_grant_put",
  actor_id: "user_1",
  hlc: makeHlc(1),
  gsn: 1,
  updates: [
    {
      id: "upd_grant_create",
      subject_id: "grant_1",
      model: "ebb",
      method: "create",
      hlc: makeHlc(1),
      data: null,
    },
    grant(content(n), 1),
  ],
});

const patchGrant = (key: string, value: string, gsn: number, ms: number): Action => ({
  id: `act_grant_${gsn}`,
  actor_id: "user_1",
  hlc: makeHlc(ms),
  gsn,
  updates: [grant({ [key]: leaf(value, ms) }, gsn)],
});

const grantOf = (entity: Entity | undefined): FieldValue | undefined => entity?.data.fields.grant;

describe("replica map fields over the flip point", () => {
  it("adopts a large map from a put and keeps the wire view intact", () => {
    const replica = createReplica();
    const put = putDoc(MAP_FIELD_FLIP_POINT + 100);
    replica.ingest(put, put.updates, 1);

    const content = contentOf(replica.get("doc_1"));
    expect(content !== undefined && isShardedMapField(content)).toBe(true);
    expect(Object.keys((content as { map: Record<string, FieldValue> }).map)).toHaveLength(
      MAP_FIELD_FLIP_POINT + 100,
    );
  });

  it("merges a one-key patch with the same result as the flat wire merge", () => {
    const replica = createReplica();
    const put = putDoc(1000);
    replica.ingest(put, put.updates, 1);
    const patch = patchRun("run_42", "edited", 2, 2);
    replica.ingest(patch, patch.updates, 2);

    const content = contentOf(replica.get("doc_1")) as { map: Record<string, FieldValue> };
    expect(content.map.run_42).toEqual(leaf("edited", 2));
    expect(Object.keys(content.map)).toHaveLength(1000);
  });

  it("keeps a losing patch on the same data reference across the container", () => {
    const replica = createReplica();
    const put = putDoc(1000);
    replica.ingest(put, put.updates, 1);
    const before = replica.get("doc_1");
    const revision = replica.revision;

    const patch = patchRun("run_0", "stale", 2, 0);
    replica.ingest(patch, patch.updates, 2);

    const after = replica.get("doc_1");
    expect(after?.data).toBe(before?.data);
    expect(replica.revision).toBe(revision);
  });

  it("bumps the revision on an equal-HLC tiebreak inside a container", () => {
    const replica = createReplica();
    const put = putDoc(1000);
    replica.ingest(put, put.updates, 1);
    const revision = replica.revision;

    const patch = action(
      updates({ content: { map: { run_0: leaf("tie", 1, "u_zzz") } } }, "merge", 2),
      2,
      1,
    );
    replica.ingest(patch, patch.updates, 2);

    const content = contentOf(replica.get("doc_1")) as { map: Record<string, FieldValue> };
    expect(content.map.run_0).toEqual(leaf("tie", 1, "u_zzz"));
    expect(replica.revision).toBeGreaterThan(revision);
  });

  it("keeps the resident container in the in-memory record", () => {
    const replica = createReplica();
    const put = putGrant(1000);
    replica.ingest(put, put.updates, 1);
    const patch = patchGrant("run_0", "edited", 2, 2);
    replica.ingest(patch, patch.updates, 2);

    // The replica holds the wide value as a resident container ...
    const resident = grantOf(replica.get("grant_1"));
    expect(resident !== undefined && isShardedMapField(resident)).toBe(true);

    // ... and its in-memory record shares the resident field value: there is
    // no store or wire boundary to flatten it at.
    const record = replica.toRecord();
    const persisted = record.entries[0]?.fields.grant as FieldValue;

    expect(isShardedMapField(persisted)).toBe(true);
    expect((persisted as { map: Record<string, FieldValue> }).map).toEqual({
      ...content(1000),
      run_0: leaf("edited", 2),
    });
  });

  it("keeps the container when the record is loaded back", () => {
    const replica = createReplica();
    const put = putGrant(1000);
    replica.ingest(put, put.updates, 1);
    const patch = patchGrant("run_0", "edited", 2, 2);
    replica.ingest(patch, patch.updates, 2);
    const record = replica.toRecord();

    const reloaded = createReplica();
    reloaded.load(record);

    const adopted = grantOf(reloaded.get("grant_1"));
    expect(adopted !== undefined && isShardedMapField(adopted)).toBe(true);
    expect((adopted as { map: Record<string, FieldValue> }).map.run_0).toEqual(
      leaf("edited", 2, "u_2"),
    );
  });

  it("adopts a large map read through the cold-read seam", async () => {
    const row: Entity = {
      id: "doc_1",
      model: "doc",
      data: { fields: { title: leaf("Doc"), content: { map: content(600) } } },
      exists: true,
      created_hlc: makeHlc(1),
      updated_hlc: makeHlc(1),
      deleted_hlc: null,
      last_gsn: 1,
    };
    const replica = createReplica({
      readComponent: async () => row,
    });

    const opened = await replica.read("doc_1", ["doc/content"]);
    const openedContent = contentOf(opened ?? undefined);
    expect(openedContent !== undefined && isShardedMapField(openedContent)).toBe(true);
  });

  it("leaves a map below the flip point on the plain object", () => {
    const replica = createReplica();
    const put = putDoc(MAP_FIELD_FLIP_POINT - 1);
    replica.ingest(put, put.updates, 1);

    const content = contentOf(replica.get("doc_1"));
    expect(content !== undefined && isShardedMapField(content)).toBe(false);
  });
});
