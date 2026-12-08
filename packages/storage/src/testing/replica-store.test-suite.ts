import { describe, expect, it } from "vitest";
import { makeHlc, type Entity, type FieldValue } from "@ebbjs/core";
import type { ReplicaRecord, ReplicaStore } from "../types/replica-store";
import { REPLICA_RECORD_FORMAT } from "../internal/replica-record";
import { adoptMapFields, isShardedMapField, MAP_FIELD_FLIP_POINT } from "../internal/map-field";
import { entryOf, type RowEntry } from "../replica/row-index";
import { buildTodoEntity, HLC_BASE } from "./fixtures";

export interface ReplicaStoreTestSuiteOptions {
  name: string;
  factory: () => Promise<ReplicaStore> | ReplicaStore;
}

/** One leaf field value, enough for a map of any size. */
const leaf = (value: string): FieldValue => ({
  value,
  update_id: `u_${value}`,
  hlc: makeHlc(HLC_BASE),
});

/** A map field one key past the point a resident map becomes a container. */
const wideMap = (): Record<string, FieldValue> =>
  Object.fromEntries(
    Array.from({ length: MAP_FIELD_FLIP_POINT + 100 }, (_, index) => [
      `run_${index}`,
      leaf(`v${index}`),
    ]),
  );

const todoRow = (id: string, title: string): Entity =>
  buildTodoEntity(id, title, makeHlc(HLC_BASE));

/** The versions a row's entry carries: one per component it bears. */
const versionsOf = (row: Entity): Readonly<Record<string, number>> =>
  Object.fromEntries(Object.keys(row.data.fields).map((field) => [`${row.model}/${field}`, 1]));

const entryFor = (row: Entity): RowEntry => entryOf(row, versionsOf(row));

const buildRecord = (overrides: Partial<ReplicaRecord> = {}): ReplicaRecord => ({
  format: REPLICA_RECORD_FORMAT,
  position: 7,
  revision: 3,
  entries: [entryFor(todoRow("todo_1", "Hello")), entryFor(todoRow("todo_2", "World"))],
  ...overrides,
});

/**
 * An entry whose `content` field is a resident sharded container, the shape the
 * replica holds once a map grows past the flip point. A record holding one is
 * only a legal payload if the store flattens it on save.
 */
const shardedEntry = (id: string): RowEntry => {
  const row = todoRow(id, "Hello");
  const entry = entryFor(row);
  return {
    ...entry,
    components: [...entry.components, `${row.model}/content`],
    versions: { ...entry.versions, [`${row.model}/content`]: 1 },
    fields: adoptMapFields({ ...entry.fields, content: { map: wideMap() } }),
  };
};

const fieldOf = (entry: RowEntry, field: string): FieldValue | undefined => entry.fields[field];

export const defineReplicaStoreTests = ({ name, factory }: ReplicaStoreTestSuiteOptions): void => {
  describe(`${name} ReplicaStore`, () => {
    it("reads null before anything is saved", async () => {
      const store = await factory();
      expect(await store.load()).toBe(null);
    });

    it("round-trips entries plus position and revision", async () => {
      const store = await factory();
      const record = buildRecord();
      await store.save(record);
      expect(await store.load()).toEqual(record);
    });

    it("round-trips an empty replica", async () => {
      const store = await factory();
      const record = buildRecord({ position: 0, revision: 0, entries: [] });
      await store.save(record);
      expect(await store.load()).toEqual(record);
    });

    it("overwrites the single slot", async () => {
      const store = await factory();
      await store.save(buildRecord());
      const next = buildRecord({
        position: 9,
        revision: 4,
        entries: [entryFor(todoRow("todo_3", "Third"))],
      });
      await store.save(next);
      expect(await store.load()).toEqual(next);
    });

    it("clears the record", async () => {
      const store = await factory();
      await store.save(buildRecord());
      await store.clear();
      expect(await store.load()).toBe(null);
    });

    it("reads an unknown format as null", async () => {
      const store = await factory();
      await store.save(buildRecord({ format: 999 }));
      expect(await store.load()).toBe(null);
    });

    it("reads a negative watermark as null", async () => {
      const store = await factory();
      await store.save(buildRecord({ position: -1 }));
      expect(await store.load()).toBe(null);
    });

    it("reads a fractional revision as null", async () => {
      const store = await factory();
      await store.save(buildRecord({ revision: 1.5 }));
      expect(await store.load()).toBe(null);
    });

    it("recovers when a valid record replaces a corrupt one", async () => {
      const store = await factory();
      await store.save(buildRecord({ format: 999 }));
      expect(await store.load()).toBe(null);

      const record = buildRecord();
      await store.save(record);
      expect(await store.load()).toEqual(record);
    });

    it("round-trips a field past the map flip point and adopts it back", async () => {
      const store = await factory();
      const saved = shardedEntry("todo_1");
      const field = fieldOf(saved, "content");
      // The record entering the store carries a resident container: only the
      // store's flatten step can turn it into a payload.
      expect(field !== undefined && isShardedMapField(field)).toBe(true);

      const record = buildRecord({ entries: [saved] });
      await store.save(record);

      const loaded = await store.load();
      expect(loaded).toEqual(record);
      const reloaded = fieldOf((loaded as ReplicaRecord).entries[0] as RowEntry, "content");
      expect(reloaded).toEqual({ map: wideMap() });
      // The loader adopts the wire record back into the resident shape.
      expect(reloaded !== undefined && isShardedMapField(reloaded)).toBe(true);
    });
  });
};
