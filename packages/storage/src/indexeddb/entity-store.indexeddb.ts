import type { IDBPTransaction, IDBPDatabase, StoreNames } from "idb";
import { EBB_COMPONENTS, fieldComponent, type Entity, type FieldValue } from "@ebbjs/core";

import type { RowEntry } from "../replica/row-index";
import type {
  ComponentWrite,
  EntityStore,
  MembershipLink,
  RebuildRowsOptions,
  RebuiltRows,
  RelationshipIndexQuery,
  RowMeta,
  WriteComponentsOptions,
} from "../types/entity-store";
import {
  componentOfWrite,
  entityOfRowState,
  entryFromStoredRow,
  indexDeltaFor,
  indexNeedFor,
  metaFromEntity,
  planComponentWrite,
  retainedVersions,
  type StoredRowState,
} from "../internal/component-store";
import {
  addIndexRow,
  forwardIndexDelta,
  forwardMembershipIndexKey,
  liveMembershipLinks,
  liveSourceIds,
  membershipIndexKey,
  removeIndexRow,
  reverseIndexDelta,
  reverseIndexKey,
  type IndexDelta,
} from "../internal/reverse-index";
import { APPLIED_POSITION_SEQUENCE_ID, type EbbDBSchema } from "./schema";

type Tx<M extends IDBTransactionMode> = IDBPTransaction<EbbDBSchema, StoreNames<EbbDBSchema>[], M>;

/** The `[id, ...]` range covering every component of row `id`. */
const rowComponentsRange = (id: string): IDBKeyRange =>
  IDBKeyRange.bound([id], [id, []], false, false);

const readComponentsIn = async <M extends IDBTransactionMode>(
  tx: Tx<M>,
  id: string,
): Promise<Map<string, FieldValue>> => {
  const stored = await tx.objectStore("components").getAll(rowComponentsRange(id));
  const components = new Map<string, FieldValue>();
  for (const record of stored) components.set(record.component, record.value);
  return components;
};

const readRowIn = async <M extends IDBTransactionMode>(
  tx: Tx<M>,
  id: string,
): Promise<StoredRowState | null> => {
  const meta = await tx.objectStore("rows").get(id);
  if (meta === undefined) return null;
  return { meta, components: await readComponentsIn(tx, id) };
};

const applyIndexDeltaIn = async (tx: Tx<"readwrite">, delta: IndexDelta): Promise<void> => {
  const store = tx.objectStore("relationships");
  for (const entry of delta.remove) {
    const record = await store.get(entry.key);
    const rows = removeIndexRow(record?.rows, entry);
    if (rows === null) await store.delete(entry.key);
    else await store.put({ key: entry.key, rows });
  }
  for (const entry of delta.add) {
    const record = await store.get(entry.key);
    await store.put({ key: entry.key, rows: addIndexRow(record?.rows, entry) });
  }
};

/**
 * Write a whole row (materialization, `set`) and reconcile every index in the
 * same transaction. Used only where the call is row-shaped by definition; the
 * per-component path below never reads or writes sibling values.
 */
const setRowIn = async (tx: Tx<"readwrite">, entity: Entity): Promise<void> => {
  const previous = await readRowIn(tx, entity.id);
  const nextComponents = new Map<string, FieldValue>();
  for (const [field, value] of Object.entries(entity.data.fields)) {
    nextComponents.set(fieldComponent(entity.model, field), value);
  }

  const rows = tx.objectStore("rows");
  const components = tx.objectStore("components");
  await rows.put(
    metaFromEntity(
      entity,
      retainedVersions(previous?.meta.versions ?? {}, [...nextComponents.keys()]),
    ),
  );
  for (const component of previous?.components.keys() ?? []) {
    if (!nextComponents.has(component)) await components.delete([entity.id, component]);
  }
  for (const [component, value] of nextComponents) {
    await components.put({ id: entity.id, component, value });
  }

  const previousEntity = previous === null ? undefined : entityOfRowState(previous);
  await applyIndexDeltaIn(tx, reverseIndexDelta(previousEntity, entity));
  await applyIndexDeltaIn(tx, forwardIndexDelta(previousEntity, entity));
};

/**
 * IndexedDB per-component entity store.
 *
 * `rows` holds one row envelope per id with a `model` index; `components`
 * holds one value per `(id, component)` with a `component` index. Both indexes
 * are maintained by IndexedDB in the same transaction as the row/component
 * write, and the `relationships` adjacency index is reconciled in that same
 * transaction, so one writer cannot fail between a row write and an index
 * write (#272).
 *
 * A per-component read reads one record and never loads the row; it is
 * read-only, so a non-writer instance can call it against the shared database
 * without writing anything.
 *
 * Action appends write their components eagerly through `writeComponents` in
 * the same transaction as the durable `appliedPosition` counter, so the
 * per-component store is current before a revision is published.
 */
export const createIndexedDBEntityStore = (db: IDBPDatabase<EbbDBSchema>): EntityStore => {
  /**
   * A readwrite transaction over the row, component, adjacency and sequence
   * stores. `sequence` carries the durable applied position the batch writes.
   */
  const writeTx = () => {
    const tx = db.transaction(["rows", "components", "relationships", "sequence"], "readwrite");
    // Observe an abort rejection here too, so a failed write surfaces its own
    // error rather than leaving a second unhandled rejection.
    void tx.done.catch(() => {});
    return tx;
  };

  /** Run one readwrite unit, aborting it together when any write fails. */
  const withWriteTx = async <T>(run: (tx: Tx<"readwrite">) => Promise<T>): Promise<T> => {
    const tx = writeTx();
    try {
      const result = await run(tx);
      await tx.done;
      return result;
    } catch (error) {
      try {
        tx.abort();
      } catch {
        // Already finished; surface the original failure.
      }
      throw error;
    }
  };

  const writeWholeRow = async (entity: Entity): Promise<void> => {
    await withWriteTx((tx) => setRowIn(tx, entity));
  };

  const writeComponentWrites = async (
    writes: readonly ComponentWrite[],
    options?: WriteComponentsOptions,
  ): Promise<void> => {
    const position = options?.appliedPosition;
    const versionOf = options?.versionOf;
    if (writes.length === 0 && position === undefined) return;
    await withWriteTx(async (tx) => {
      const rows = tx.objectStore("rows");
      const components = tx.objectStore("components");

      // Group by row so one batch page reads each row envelope and component
      // once and writes its final state once, rather than paying a round trip
      // per Update. Observers only ever see the state before or after the
      // batch; a row's final index movement is its initial→final diff.
      const order: string[] = [];
      const byRow = new Map<string, ComponentWrite[]>();
      for (const write of writes) {
        const id = write.update.subject_id;
        const group = byRow.get(id);
        if (group === undefined) {
          byRow.set(id, [write]);
          order.push(id);
        } else {
          group.push(write);
        }
      }

      for (const id of order) {
        const group = byRow.get(id) as ComponentWrite[];
        const touched = new Set<string>();
        for (const write of group) {
          const named = componentOfWrite(write.update);
          if (named !== null) touched.add(named);
        }

        const initialMeta = (await rows.get(id)) ?? null;
        let currentMeta: RowMeta | null = initialMeta;
        const initialComponents = new Map<string, FieldValue | undefined>();
        const currentComponents = new Map<string, FieldValue | undefined>();
        for (const component of touched) {
          const record = await components.get([id, component]);
          initialComponents.set(component, record?.value);
          currentComponents.set(component, record?.value);
        }

        let changed = false;
        for (const write of group) {
          const named = componentOfWrite(write.update);
          const previousValue = named === null ? undefined : currentComponents.get(named);
          const planned = planComponentWrite(currentMeta, named, previousValue, write, versionOf);
          if (planned === null) continue;
          changed = true;
          currentMeta = planned.meta;
          if (planned.component !== null) {
            currentComponents.set(
              planned.component,
              planned.value === null ? undefined : planned.value,
            );
          }
        }
        if (!changed || currentMeta === null) continue;

        const need = indexNeedFor(initialMeta, currentMeta, touched);
        for (const [component, needed] of [
          [EBB_COMPONENTS.link, need.link],
          [EBB_COMPONENTS.membership, need.membership],
        ] as const) {
          if (!needed || currentComponents.has(component)) continue;
          const record = await components.get([id, component]);
          initialComponents.set(component, record?.value);
          currentComponents.set(component, record?.value);
        }

        const indexDelta = need.needed
          ? indexDeltaFor(
              id,
              currentMeta.model,
              {
                deletedHlc: initialMeta?.deleted_hlc ?? null,
                link: initialComponents.get(EBB_COMPONENTS.link),
                membership: initialComponents.get(EBB_COMPONENTS.membership),
              },
              {
                deletedHlc: currentMeta.deleted_hlc,
                link: currentComponents.get(EBB_COMPONENTS.link),
                membership: currentComponents.get(EBB_COMPONENTS.membership),
              },
            )
          : null;

        await rows.put(currentMeta);
        for (const component of touched) {
          const before = initialComponents.get(component);
          const after = currentComponents.get(component);
          if (before === after) continue;
          if (after === undefined) await components.delete([id, component]);
          else await components.put({ id, component, value: after });
        }
        if (indexDelta !== null) {
          await applyIndexDeltaIn(tx, indexDelta.reverse);
          await applyIndexDeltaIn(tx, indexDelta.forward);
        }
      }

      if (position !== undefined) {
        const sequence = tx.objectStore("sequence");
        const current = (await sequence.get(APPLIED_POSITION_SEQUENCE_ID))?.value ?? 0;
        if (position > current) {
          await sequence.put({ id: APPLIED_POSITION_SEQUENCE_ID, value: position });
        }
      }
    });
  };

  const store: EntityStore = {
    async get(id: string): Promise<Entity | null> {
      const tx = db.transaction(["rows", "components"], "readonly");
      const row = await readRowIn(tx, id);
      await tx.done;
      return row === null ? null : entityOfRowState(row);
    },

    async set(entity: Entity): Promise<void> {
      await writeWholeRow(entity);
    },

    async query(model: string): Promise<readonly Entity[]> {
      const tx = db.transaction(["rows", "components"], "readonly");
      const metas = await tx.objectStore("rows").index("model").getAll(model);
      const entities: Entity[] = [];
      for (const meta of metas) {
        entities.push(entityOfRowState({ meta, components: await readComponentsIn(tx, meta.id) }));
      }
      await tx.done;
      return entities;
    },

    async queryByComponent(component: string): Promise<readonly string[]> {
      const tx = db.transaction(["components", "rows"], "readonly");
      const keys = (await tx
        .objectStore("components")
        .index("component")
        .getAllKeys(component)) as [string, string][];
      const unique = [...new Set(keys.map(([id]) => id))];
      const live: string[] = [];
      for (const id of unique) {
        const meta = await tx.objectStore("rows").get(id);
        // A tombstoned row keeps its fields, so its index entries outlive its
        // liveness: existence is only ever a question about live rows.
        if (meta !== undefined && meta.deleted_hlc === null) live.push(id);
      }
      await tx.done;
      return live.sort();
    },

    async queryByRelationship({
      as,
      type,
      targetId,
    }: RelationshipIndexQuery): Promise<readonly string[]> {
      const record = await db.get("relationships", reverseIndexKey(as, type, targetId));
      return liveSourceIds(record?.rows);
    },

    async queryByMembership(groupId: string): Promise<readonly string[]> {
      const record = await db.get("relationships", membershipIndexKey(groupId));
      return liveSourceIds(record?.rows);
    },

    async queryByMembershipEntity(entityId: string): Promise<readonly MembershipLink[]> {
      const record = await db.get("relationships", forwardMembershipIndexKey(entityId));
      return liveMembershipLinks(record?.rows);
    },

    async reset(): Promise<void> {
      await withWriteTx(async (tx) => {
        await tx.objectStore("rows").clear();
        await tx.objectStore("components").clear();
        await tx.objectStore("relationships").clear();
        await tx.objectStore("sequence").put({ id: APPLIED_POSITION_SEQUENCE_ID, value: 0 });
      });
    },

    async readComponent(id: string, component: string): Promise<FieldValue | undefined> {
      const record = await db.get("components", [id, component]);
      return record?.value;
    },

    async rowMeta(id: string): Promise<RowMeta | null> {
      return (await db.get("rows", id)) ?? null;
    },

    async componentsOf(id: string): Promise<readonly string[]> {
      const tx = db.transaction("components", "readonly");
      const keys = (await tx.objectStore("components").getAllKeys(rowComponentsRange(id))) as [
        string,
        string,
      ][];
      await tx.done;
      return keys.map(([, component]) => component).sort();
    },

    async idsByModel(model: string): Promise<readonly string[]> {
      const keys = (await db.getAllKeysFromIndex("rows", "model", model)) as string[];
      return [...keys].sort();
    },

    async writeComponent(write: ComponentWrite): Promise<void> {
      await writeComponentWrites([write]);
    },

    async writeComponents(
      writes: readonly ComponentWrite[],
      options?: WriteComponentsOptions,
    ): Promise<void> {
      await writeComponentWrites(writes, options);
    },

    async appliedPosition(): Promise<number> {
      const row = await db.get("sequence", APPLIED_POSITION_SEQUENCE_ID);
      return row?.value ?? 0;
    },

    async rebuildRows(options?: RebuildRowsOptions): Promise<RebuiltRows> {
      const readValue = options?.readValue ?? (() => true);
      const tx = db.transaction(["rows", "components"], "readonly");
      const rows = tx.objectStore("rows");
      const components = tx.objectStore("components");
      const metas = await rows.getAll();
      const keys = (await components.getAllKeys()) as [string, string][];
      const carriedById = new Map<string, string[]>();
      const names = new Set<string>();
      for (const [id, component] of keys) {
        const carried = carriedById.get(id);
        if (carried === undefined) carriedById.set(id, [component]);
        else carried.push(component);
        names.add(component);
      }
      const valuesById = new Map<string, Map<string, FieldValue>>();
      let leafComponentsRead = 0;
      for (const component of names) {
        if (!readValue(component)) continue;
        const records = await components.index("component").getAll(component);
        for (const record of records) {
          let values = valuesById.get(record.id);
          if (values === undefined) valuesById.set(record.id, (values = new Map()));
          values.set(component, record.value);
          leafComponentsRead += 1;
        }
      }
      await tx.done;
      const entries: RowEntry[] = [];
      for (const meta of metas) {
        const carried = [...(carriedById.get(meta.id) ?? [])].sort();
        entries.push(
          entryFromStoredRow(
            meta,
            carried,
            valuesById.get(meta.id) ?? new Map<string, FieldValue>(),
          ),
        );
      }
      entries.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
      return { entries, rows: entries.length, leafComponentsRead };
    },
  };

  return store;
};
