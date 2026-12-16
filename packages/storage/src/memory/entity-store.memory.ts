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
  VersionOf,
  WriteComponentsOptions,
} from "../types/entity-store";
import {
  componentOfWrite,
  entityOfRowState,
  entryFromStoredRow,
  indexDeltaFor,
  indexNeedForWrite,
  metaFromEntity,
  planComponentWrite,
  retainedVersions,
  type StoredRowState,
} from "../internal/component-store";
import {
  applyIndexDelta,
  forwardIndexDelta,
  forwardMembershipIndexKey,
  liveMembershipLinks,
  liveSourceIds,
  membershipIndexKey,
  reverseIndexDelta,
  reverseIndexKey,
  type ReverseIndex,
} from "../internal/reverse-index";

interface EntityStoreState {
  rows: Map<string, StoredRowState>;
  modelIndex: Map<string, Set<string>>;
  componentIndex: Map<string, Set<string>>;
  index: ReverseIndex;
  appliedPosition: number;
}

/**
 * A write-local copy of the store. Maps and rows are cloned on first use, so
 * a batch produces a new state and never mutates the one a reader holds. A
 * single write still copies the three top-level maps; batching amortizes that
 * over the page, and a persistent structure is the follow-up if it measures.
 */
interface Draft extends EntityStoreState {
  readonly clonedRows: Set<string>;
  readonly clonedModelKeys: Set<string>;
  readonly clonedComponentKeys: Set<string>;
}

const cloneValue = (value: FieldValue): FieldValue =>
  JSON.parse(JSON.stringify(value)) as FieldValue;

const emptyState = (): EntityStoreState => ({
  rows: new Map(),
  modelIndex: new Map(),
  componentIndex: new Map(),
  index: {},
  appliedPosition: 0,
});

const draftOf = (state: EntityStoreState): Draft => ({
  rows: new Map(state.rows),
  modelIndex: new Map(state.modelIndex),
  componentIndex: new Map(state.componentIndex),
  index: state.index,
  appliedPosition: state.appliedPosition,
  clonedRows: new Set(),
  clonedModelKeys: new Set(),
  clonedComponentKeys: new Set(),
});

/** The row a draft owns a mutable copy of, cloning it on first use. */
const rowForWrite = (draft: Draft, id: string): StoredRowState | undefined => {
  const current = draft.rows.get(id);
  if (current === undefined) return undefined;
  if (draft.clonedRows.has(id)) return current;
  const copy: StoredRowState = { meta: current.meta, components: new Map(current.components) };
  draft.rows.set(id, copy);
  draft.clonedRows.add(id);
  return copy;
};

/** An index set the draft owns, copied from the previous state on first use. */
const setForWrite = (
  map: Map<string, Set<string>>,
  cloned: Set<string>,
  key: string,
): Set<string> => {
  const existing = map.get(key);
  if (existing !== undefined && cloned.has(key)) return existing;
  const copy = new Set(existing ?? []);
  map.set(key, copy);
  cloned.add(key);
  return copy;
};

const addIndexedId = (
  map: Map<string, Set<string>>,
  cloned: Set<string>,
  key: string,
  id: string,
): void => {
  setForWrite(map, cloned, key).add(id);
};

const removeIndexedId = (
  map: Map<string, Set<string>>,
  cloned: Set<string>,
  key: string,
  id: string,
): void => {
  if (!map.has(key)) return;
  const ids = setForWrite(map, cloned, key);
  ids.delete(id);
  if (ids.size === 0) map.delete(key);
};

/**
 * MemoryEntityStore — in-memory per-component implementation of EntityStore.
 *
 * ## State
 * - `rows` — id → row envelope plus one value per component it carries
 * - `modelIndex` — model → row ids
 * - `componentIndex` — component name → row ids carrying it
 * - `index` — reverse and forward adjacency keys, derived from
 *   `ebb/link` and `ebb/membership`
 * - `appliedPosition` — the highest Action log position whose component
 *   writes have been applied
 *
 * A component write touches only its component record and the row envelope;
 * the model, component and edge indexes move in the same synchronous step,
 * so there is no window between the row write and an index write.
 *
 * ## Immutability
 * Public methods return copies of rows and values, and every write replaces
 * the state with a new one so a reader's earlier snapshot is unchanged.
 */
export const createMemoryEntityStore = (): EntityStore => {
  let state = emptyState();

  const commit = (draft: Draft): void => {
    state = {
      rows: draft.rows,
      modelIndex: draft.modelIndex,
      componentIndex: draft.componentIndex,
      index: draft.index,
      appliedPosition: draft.appliedPosition,
    };
  };

  const writeMeta = (draft: Draft, meta: RowMeta): StoredRowState => {
    const existing = rowForWrite(draft, meta.id);
    if (existing === undefined) {
      const created: StoredRowState = { meta, components: new Map() };
      draft.rows.set(meta.id, created);
      draft.clonedRows.add(meta.id);
      addIndexedId(draft.modelIndex, draft.clonedModelKeys, meta.model, meta.id);
      return created;
    }
    if (existing.meta.model !== meta.model) {
      removeIndexedId(draft.modelIndex, draft.clonedModelKeys, existing.meta.model, meta.id);
      addIndexedId(draft.modelIndex, draft.clonedModelKeys, meta.model, meta.id);
    }
    existing.meta = meta;
    return existing;
  };

  /** Replace a whole row and reconcile every index against the previous row. */
  const setRow = (draft: Draft, entity: Entity): void => {
    const previous = draft.rows.get(entity.id);
    const previousEntity = previous === undefined ? undefined : entityOfRowState(previous);
    const nextComponents = new Map<string, FieldValue>();
    for (const [field, value] of Object.entries(entity.data.fields)) {
      nextComponents.set(fieldComponent(entity.model, field), cloneValue(value));
    }
    const nextMeta = metaFromEntity(
      entity,
      retainedVersions(previous?.meta.versions ?? {}, [...nextComponents.keys()]),
    );

    for (const component of previous?.components.keys() ?? []) {
      if (!nextComponents.has(component)) {
        removeIndexedId(draft.componentIndex, draft.clonedComponentKeys, component, entity.id);
      }
    }
    for (const component of nextComponents.keys()) {
      if (!previous?.components.has(component)) {
        addIndexedId(draft.componentIndex, draft.clonedComponentKeys, component, entity.id);
      }
    }
    if (previous === undefined) {
      addIndexedId(draft.modelIndex, draft.clonedModelKeys, nextMeta.model, entity.id);
    } else if (previous.meta.model !== nextMeta.model) {
      removeIndexedId(draft.modelIndex, draft.clonedModelKeys, previous.meta.model, entity.id);
      addIndexedId(draft.modelIndex, draft.clonedModelKeys, nextMeta.model, entity.id);
    }
    draft.rows.set(entity.id, { meta: nextMeta, components: nextComponents });
    draft.clonedRows.add(entity.id);

    const reverse = reverseIndexDelta(previousEntity, entity);
    const forward = forwardIndexDelta(previousEntity, entity);
    draft.index = applyIndexDelta(applyIndexDelta(draft.index, reverse), forward);
  };

  const applySet = (entity: Entity): void => {
    const draft = draftOf(state);
    setRow(draft, entity);
    commit(draft);
  };

  const writeOne = (draft: Draft, write: ComponentWrite, versionOf?: VersionOf): void => {
    const id = write.update.subject_id;
    const component = componentOfWrite(write.update);
    const previousRow = draft.rows.get(id);
    const previousMeta = previousRow?.meta ?? null;
    const previousValue = component === null ? undefined : previousRow?.components.get(component);
    const planned = planComponentWrite(previousMeta, component, previousValue, write, versionOf);
    if (planned === null) return;

    const { meta, component: named, value } = planned;
    if (indexNeedForWrite(previousMeta, meta, component).needed) {
      const previousLink =
        component === EBB_COMPONENTS.link
          ? previousValue
          : previousRow?.components.get(EBB_COMPONENTS.link);
      const previousMembership =
        component === EBB_COMPONENTS.membership
          ? previousValue
          : previousRow?.components.get(EBB_COMPONENTS.membership);
      const nextLink = component === EBB_COMPONENTS.link ? (value ?? undefined) : previousLink;
      const nextMembership =
        component === EBB_COMPONENTS.membership ? (value ?? undefined) : previousMembership;
      const { reverse, forward } = indexDeltaFor(
        id,
        meta.model,
        {
          deletedHlc: previousMeta?.deleted_hlc ?? null,
          link: previousLink,
          membership: previousMembership,
        },
        { deletedHlc: meta.deleted_hlc, link: nextLink, membership: nextMembership },
      );
      draft.index = applyIndexDelta(applyIndexDelta(draft.index, reverse), forward);
    }

    const row = writeMeta(draft, meta);
    if (named === null) return;
    if (value === null) {
      if (row.components.delete(named)) {
        removeIndexedId(draft.componentIndex, draft.clonedComponentKeys, named, id);
      }
      return;
    }
    const existed = row.components.has(named);
    row.components.set(named, cloneValue(value));
    if (!existed) {
      addIndexedId(draft.componentIndex, draft.clonedComponentKeys, named, id);
    }
  };

  const readIndex = (key: string): readonly string[] => liveSourceIds(state.index[key]);

  const store: EntityStore = {
    async get(id: string): Promise<Entity | null> {
      const row = state.rows.get(id);
      return row === undefined ? null : entityOfRowState(row);
    },

    async set(entity: Entity): Promise<void> {
      applySet(entity);
    },

    async query(type: string): Promise<readonly Entity[]> {
      const ids = state.modelIndex.get(type);
      if (ids === undefined) return [];
      const rows: Entity[] = [];
      for (const id of ids) {
        const row = state.rows.get(id);
        if (row !== undefined) rows.push(entityOfRowState(row));
      }
      return rows;
    },

    async queryByComponent(component: string): Promise<readonly string[]> {
      // A tombstoned row keeps its fields, so it stays in the index; existence
      // is only ever a question about live rows.
      return [...(state.componentIndex.get(component) ?? [])]
        .filter((id) => state.rows.get(id)?.meta.deleted_hlc === null)
        .sort();
    },

    async queryByRelationship({
      as,
      type,
      targetId,
    }: RelationshipIndexQuery): Promise<readonly string[]> {
      return readIndex(reverseIndexKey(as, type, targetId));
    },

    async queryByMembership(groupId: string): Promise<readonly string[]> {
      return readIndex(membershipIndexKey(groupId));
    },

    async queryByMembershipEntity(entityId: string): Promise<readonly MembershipLink[]> {
      return liveMembershipLinks(state.index[forwardMembershipIndexKey(entityId)]);
    },

    async reset(): Promise<void> {
      state = emptyState();
    },

    async readComponent(id: string, component: string): Promise<FieldValue | undefined> {
      const value = state.rows.get(id)?.components.get(component);
      return value === undefined ? undefined : cloneValue(value);
    },

    async rowMeta(id: string): Promise<RowMeta | null> {
      const row = state.rows.get(id);
      return row === undefined ? null : { ...row.meta };
    },

    async componentsOf(id: string): Promise<readonly string[]> {
      const row = state.rows.get(id);
      return row === undefined ? [] : [...row.components.keys()].sort();
    },

    async idsByModel(model: string): Promise<readonly string[]> {
      return [...(state.modelIndex.get(model) ?? [])].sort();
    },

    async writeComponent(write: ComponentWrite): Promise<void> {
      const draft = draftOf(state);
      writeOne(draft, write);
      commit(draft);
    },

    async writeComponents(
      writes: readonly ComponentWrite[],
      options?: WriteComponentsOptions,
    ): Promise<void> {
      const position = options?.appliedPosition;
      if (writes.length === 0 && position === undefined) return;
      const draft = draftOf(state);
      for (const write of writes) writeOne(draft, write, options?.versionOf);
      if (position !== undefined) {
        draft.appliedPosition = Math.max(draft.appliedPosition, position);
      }
      commit(draft);
    },

    async appliedPosition(): Promise<number> {
      return state.appliedPosition;
    },

    async rebuildRows(options?: RebuildRowsOptions): Promise<RebuiltRows> {
      const readValue = options?.readValue ?? (() => true);
      const entries: RowEntry[] = [];
      let leafComponentsRead = 0;
      for (const row of state.rows.values()) {
        const carried = [...row.components.keys()].sort();
        const values = new Map<string, FieldValue>();
        for (const component of carried) {
          if (!readValue(component)) continue;
          const value = row.components.get(component);
          if (value === undefined) continue;
          values.set(component, value);
          leafComponentsRead += 1;
        }
        entries.push(entryFromStoredRow(row.meta, carried, values));
      }
      entries.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
      return { entries, rows: entries.length, leafComponentsRead };
    },
  };

  return store;
};
