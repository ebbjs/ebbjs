import {
  componentField,
  EBB_COMPONENTS,
  isComponentUpdate,
  type Entity,
  type FieldValue,
  type Update,
} from "@ebbjs/core";

import type { ComponentWrite, RowMeta } from "../types/entity-store";
import { applyUpdate } from "./materialize";
import { forwardIndexDelta, reverseIndexDelta, type IndexDelta } from "./reverse-index";

/**
 * Row-write derivation shared by the per-component stores: one Update against
 * a row envelope and the one component it names. Each adapter owns its own
 * read/write medium and batching; the derivation of the write is shared, so
 * memory and IndexedDB cannot disagree about the resulting row or value.
 */

/** The row envelope of a materialized entity. */
export const metaFromEntity = (entity: Entity): RowMeta => ({
  id: entity.id,
  model: entity.model,
  exists: entity.exists,
  created_hlc: entity.created_hlc,
  updated_hlc: entity.updated_hlc,
  deleted_hlc: entity.deleted_hlc,
  last_gsn: entity.last_gsn,
});

/** A materialized row from its envelope and field values. */
export const entityFromMeta = (
  meta: RowMeta,
  fields: Readonly<Record<string, FieldValue>>,
): Entity => ({
  id: meta.id,
  model: meta.model,
  data: { fields },
  exists: meta.exists,
  created_hlc: meta.created_hlc,
  updated_hlc: meta.updated_hlc,
  deleted_hlc: meta.deleted_hlc,
  last_gsn: meta.last_gsn,
});

/** The component an Update names, or `null` for a row-scoped create/delete. */
export const componentOfWrite = (update: Update): string | null =>
  isComponentUpdate(update) ? update.component : null;

/** A row envelope plus the component values the durable store holds for it. */
export interface StoredRowState {
  meta: RowMeta;
  components: Map<string, FieldValue>;
}

/** The entity shape a stored row presents to a caller. */
export const entityOfRowState = (row: StoredRowState): Entity => {
  const fields: Record<string, FieldValue> = {};
  for (const [component, value] of row.components) {
    fields[componentField(component)] = value;
  }
  return entityFromMeta(row.meta, fields);
};

/** The row as one Update sees it: its envelope plus only the component it names. */
const minimalRow = (
  meta: RowMeta | null,
  component: string | null,
  value: FieldValue | undefined,
): Entity | null => {
  if (meta === null) return null;
  const fields =
    component !== null && value !== undefined ? { [componentField(component)]: value } : {};
  return entityFromMeta(meta, fields);
};

/** What one Update leaves behind in the durable row store. */
interface PlannedWrite {
  readonly meta: RowMeta;
  /** The component the write names, or `null` for create/delete. */
  readonly component: string | null;
  /** The component's next value, or `null` when it is dropped. */
  readonly value: FieldValue | null;
}

/**
 * Apply one Update against the row envelope and, for a component Update, the
 * previous value of the component it names. Returns `null` when the Update is
 * a no-op for an absent row (a `drop` or `delete`).
 */
export const planComponentWrite = (
  previousMeta: RowMeta | null,
  component: string | null,
  previousValue: FieldValue | undefined,
  write: ComponentWrite,
): PlannedWrite | null => {
  const row = minimalRow(previousMeta, component, previousValue);
  const next = applyUpdate(row, write.update, write.gsn, write.hlc);
  if (next === null) return null;
  const meta = metaFromEntity(next);
  if (component === null) return { meta, component: null, value: null };
  const value = next.data.fields[componentField(component)];
  return { meta, component, value: value ?? null };
};

/** Both directions of the edge/membership index a row contributes. */
interface IndexDeltaPair {
  readonly reverse: IndexDelta;
  readonly forward: IndexDelta;
}

/** The component values and deletion state that feed the adjacency index. */
interface IndexSide {
  readonly deletedHlc: string | null;
  readonly link: FieldValue | undefined;
  readonly membership: FieldValue | undefined;
}

/** Which adjacency components a write must read to reconcile the index. */
export interface IndexNeed {
  readonly link: boolean;
  readonly membership: boolean;
  readonly needed: boolean;
}

/**
 * Whether a row's write can move the edge or membership index: a touched
 * `ebb/` adjacency component, or a write that toggles the row's tombstone.
 * One rule both adapters consult, so their index reads cannot drift apart.
 */
export const indexNeedFor = (
  previousMeta: RowMeta | null,
  nextMeta: RowMeta,
  touched: ReadonlySet<string>,
): IndexNeed => {
  const deletedChanged = (previousMeta?.deleted_hlc ?? null) !== nextMeta.deleted_hlc;
  const link = deletedChanged || touched.has(EBB_COMPONENTS.link);
  const membership = deletedChanged || touched.has(EBB_COMPONENTS.membership);
  return { link, membership, needed: link || membership };
};

/** {@link indexNeedFor} for one Update. */
export const indexNeedForWrite = (
  previousMeta: RowMeta | null,
  nextMeta: RowMeta,
  component: string | null,
): IndexNeed =>
  indexNeedFor(previousMeta, nextMeta, component === null ? new Set() : new Set([component]));

/**
 * The adjacency index movement between two states of one row. The stores read
 * only the two `ebb/*` components that feed the index, never the whole row.
 */
export const indexDeltaFor = (
  id: string,
  model: string,
  previous: IndexSide,
  next: IndexSide,
): IndexDeltaPair => {
  const rowOf = (side: IndexSide): Entity => {
    const fields: Record<string, FieldValue> = {};
    if (side.link !== undefined) fields.link = side.link;
    if (side.membership !== undefined) fields.membership = side.membership;
    return entityFromMeta(
      {
        id,
        model,
        exists: true,
        created_hlc: null,
        updated_hlc: "",
        deleted_hlc: side.deletedHlc,
        last_gsn: 0,
      },
      fields,
    );
  };
  const before = rowOf(previous);
  const after = rowOf(next);
  return { reverse: reverseIndexDelta(before, after), forward: forwardIndexDelta(before, after) };
};
