import { describe, expect, it } from "vitest";
import { makeHlc, type FieldValue } from "@ebbjs/core";
import { adoptMapFields, isShardedMapField, MAP_FIELD_FLIP_POINT } from "./map-field";
import { buildTodoEntity, HLC_BASE } from "../testing/fixtures";
import { entryOf, type RowEntry } from "../replica/row-index";
import {
  adoptReplicaRecord,
  isValidReplicaRecord,
  REPLICA_RECORD_FORMAT,
  toWireReplicaRecord,
} from "./replica-record";

const row = () => buildTodoEntity("todo_1", "Hello", makeHlc(HLC_BASE));

const entry = (): RowEntry => entryOf(row(), { "todo/title": 1 });

const validRecord = (): unknown => ({
  format: REPLICA_RECORD_FORMAT,
  position: 3,
  revision: 1,
  entries: [entry()],
});

/** The record as an object a test can spread an override onto. */
const asObject = (value: unknown = validRecord()): Record<string, unknown> =>
  value as Record<string, unknown>;

const withEntry = (overrides: Record<string, unknown>): unknown => ({
  ...asObject(),
  entries: [{ ...entry(), ...overrides }],
});

const leaf = (value: string): FieldValue => ({
  value,
  update_id: `u_${value}`,
  hlc: makeHlc(HLC_BASE),
});

describe("isValidReplicaRecord", () => {
  it("accepts a well-formed record", () => {
    expect(isValidReplicaRecord(validRecord())).toBe(true);
  });

  it("rejects a non-object", () => {
    for (const value of [null, undefined, "record", 7]) {
      expect(isValidReplicaRecord(value)).toBe(false);
    }
  });

  it("rejects any format this build did not write", () => {
    expect(isValidReplicaRecord({ ...asObject(), format: 1 })).toBe(false);
    expect(isValidReplicaRecord({ ...asObject(), format: 7 })).toBe(false);
    expect(isValidReplicaRecord({ ...asObject(), format: 999 })).toBe(false);
  });

  it("rejects a negative or fractional watermark", () => {
    expect(isValidReplicaRecord({ ...asObject(), position: -1 })).toBe(false);
    expect(isValidReplicaRecord({ ...asObject(), revision: 1.5 })).toBe(false);
  });

  it("rejects a non-array entry list", () => {
    expect(isValidReplicaRecord({ ...asObject(), entries: "nope" })).toBe(false);
    expect(isValidReplicaRecord({ ...asObject(), entries: undefined })).toBe(false);
  });

  it("rejects a record still carrying the full-row entity set", () => {
    const { entries: _entries, ...rest } = asObject();
    expect(isValidReplicaRecord({ ...rest, entities: [row()] })).toBe(false);
  });

  it("rejects a malformed entry", () => {
    const withEntries = (entries: unknown): unknown => ({ ...asObject(), entries });
    expect(isValidReplicaRecord(withEntries([null]))).toBe(false);
    expect(isValidReplicaRecord(withEntries(["entry"]))).toBe(false);
    expect(isValidReplicaRecord(withEntries([[entry()]]))).toBe(false);
  });

  it("requires a string identity", () => {
    expect(isValidReplicaRecord(withEntry({ id: 123 }))).toBe(false);
    expect(isValidReplicaRecord(withEntry({ model: null }))).toBe(false);
  });

  it("requires the existence and deletion bits", () => {
    const { exists: _exists, ...withoutExists } = entry();
    expect(isValidReplicaRecord({ ...asObject(), entries: [withoutExists] })).toBe(false);
    expect(isValidReplicaRecord(withEntry({ deleted: "yes" }))).toBe(false);
  });

  it("accepts a null time and rejects a non-string one", () => {
    expect(isValidReplicaRecord(withEntry({ createdHlc: null }))).toBe(true);
    expect(isValidReplicaRecord(withEntry({ deletedHlc: null }))).toBe(true);
    expect(isValidReplicaRecord(withEntry({ createdHlc: 7 }))).toBe(false);
    expect(isValidReplicaRecord(withEntry({ deletedHlc: 7 }))).toBe(false);
    expect(isValidReplicaRecord(withEntry({ updatedHlc: 7 }))).toBe(false);
  });

  it("requires a non-negative GSN", () => {
    expect(isValidReplicaRecord(withEntry({ lastGsn: 0 }))).toBe(true);
    expect(isValidReplicaRecord(withEntry({ lastGsn: -1 }))).toBe(false);
    expect(isValidReplicaRecord(withEntry({ lastGsn: 0.5 }))).toBe(false);
  });

  it("requires the carried component names as strings", () => {
    expect(isValidReplicaRecord(withEntry({ components: ["todo/title"] }))).toBe(true);
    expect(isValidReplicaRecord(withEntry({ components: [7] }))).toBe(false);
    expect(isValidReplicaRecord(withEntry({ components: "todo/title" }))).toBe(false);
  });

  it("requires a positive integer per component version", () => {
    expect(isValidReplicaRecord(withEntry({ versions: { "todo/title": 1 } }))).toBe(true);
    expect(isValidReplicaRecord(withEntry({ versions: { "todo/title": 0 } }))).toBe(false);
    expect(isValidReplicaRecord(withEntry({ versions: { "todo/title": 1.5 } }))).toBe(false);
    expect(isValidReplicaRecord(withEntry({ versions: "1" }))).toBe(false);
  });

  it("requires edges as string triples", () => {
    const edge = { as: "todo", type: "assigned_to", targetId: "user_1" };
    expect(isValidReplicaRecord(withEntry({ edges: [edge] }))).toBe(true);
    expect(isValidReplicaRecord(withEntry({ edges: [{ as: "todo", type: "x" }] }))).toBe(false);
    expect(isValidReplicaRecord(withEntry({ edges: [{ ...edge, targetId: 1 }] }))).toBe(false);
    expect(isValidReplicaRecord(withEntry({ edges: null }))).toBe(false);
  });

  it("requires membership as null or a string pair", () => {
    expect(isValidReplicaRecord(withEntry({ membership: null }))).toBe(true);
    expect(
      isValidReplicaRecord(withEntry({ membership: { groupId: "g_1", entityId: "todo_1" } })),
    ).toBe(true);
    expect(isValidReplicaRecord(withEntry({ membership: { groupId: "g_1" } }))).toBe(false);
    expect(
      isValidReplicaRecord(withEntry({ membership: { groupId: 1, entityId: "todo_1" } })),
    ).toBe(false);
  });

  it("requires the field set as a plain object", () => {
    expect(isValidReplicaRecord(withEntry({ fields: {} }))).toBe(true);
    expect(isValidReplicaRecord(withEntry({ fields: null }))).toBe(false);
    expect(isValidReplicaRecord(withEntry({ fields: [] }))).toBe(false);
    expect(isValidReplicaRecord(withEntry({ fields: { title: "Hello" } }))).toBe(false);
  });

  it("rejects a row whose tombstone facts disagree", () => {
    // `deleted` and `deletedHlc` are one fact. A record that states both and
    // contradicts itself would load a row that is and is not tombstoned.
    expect(isValidReplicaRecord(withEntry({ deleted: false, deletedHlc: null }))).toBe(true);
    expect(isValidReplicaRecord(withEntry({ deleted: true, deletedHlc: makeHlc(HLC_BASE) }))).toBe(
      true,
    );
    expect(isValidReplicaRecord(withEntry({ deleted: true, deletedHlc: null }))).toBe(false);
    expect(isValidReplicaRecord(withEntry({ deleted: false, deletedHlc: makeHlc(HLC_BASE) }))).toBe(
      false,
    );
  });

  it("rejects repeat component names", () => {
    expect(isValidReplicaRecord(withEntry({ components: ["todo/title", "todo/title"] }))).toBe(
      false,
    );
  });

  it("rejects a tombstoned row that still names edges or membership", () => {
    const dead = { deleted: true, deletedHlc: makeHlc(HLC_BASE) };
    expect(isValidReplicaRecord(withEntry({ ...dead, edges: [], membership: null }))).toBe(true);
    expect(
      isValidReplicaRecord(
        withEntry({ ...dead, edges: [{ as: "todo", type: "x", targetId: "user_1" }] }),
      ),
    ).toBe(false);
    expect(
      isValidReplicaRecord(withEntry({ ...dead, membership: { groupId: "g_1", entityId: "t_1" } })),
    ).toBe(false);
  });

  it("rejects a value the entry does not carry as a component", () => {
    // A row holding a value it does not bear would report it resident while
    // `components()` denies it, and `toRecord` would drop it on the next save.
    expect(isValidReplicaRecord(withEntry({ components: [], fields: { title: leaf("Hi") } }))).toBe(
      false,
    );
    expect(
      isValidReplicaRecord(
        withEntry({ components: ["todo/title"], fields: { title: leaf("Hi") } }),
      ),
    ).toBe(true);
  });
});

describe("record boundary", () => {
  const wideMap = (): Record<string, FieldValue> =>
    Object.fromEntries(
      Array.from({ length: MAP_FIELD_FLIP_POINT + 100 }, (_, index) => [
        `run_${index}`,
        leaf(`v${index}`),
      ]),
    );

  const sharded = (): RowEntry => {
    const base = entry();
    return {
      ...base,
      components: [...base.components, "todo/content"],
      versions: { ...base.versions, "todo/content": 1 },
      fields: adoptMapFields({ ...base.fields, content: { map: wideMap() } }),
    };
  };

  it("flattens a resident container to the wire shape on save", () => {
    const record = {
      format: REPLICA_RECORD_FORMAT,
      position: 0,
      revision: 0,
      entries: [sharded()],
    };
    const wire = toWireReplicaRecord(record);
    const field = wire.entries[0]?.fields.content;

    expect(field !== undefined && isShardedMapField(field)).toBe(false);
    expect(field).toEqual({ map: wideMap() });
    expect(isValidReplicaRecord(wire)).toBe(true);
  });

  it("adopts the wire shape back into a resident container on load", () => {
    const wire = toWireReplicaRecord({
      format: REPLICA_RECORD_FORMAT,
      position: 0,
      revision: 0,
      entries: [sharded()],
    });
    const adopted = adoptReplicaRecord(wire);
    const field = adopted.entries[0]?.fields.content;

    expect(field !== undefined && isShardedMapField(field)).toBe(true);
    expect(adopted.entries[0]?.fields.title).toEqual(entry().fields.title);
  });

  it("returns the record by reference when no field is a container", () => {
    const record = {
      format: REPLICA_RECORD_FORMAT,
      position: 0,
      revision: 0,
      entries: [entry()],
    };
    expect(toWireReplicaRecord(record)).toBe(record);
    expect(adoptReplicaRecord(record)).toBe(record);
  });
});
