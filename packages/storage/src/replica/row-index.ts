import {
  componentField,
  fieldComponent,
  isFieldMap,
  linkEdges,
  systemValueString,
  type Entity,
  type FieldValue,
  type LinkEdge,
} from "@ebbjs/core";

import { jsonBytes } from "./size";

/**
 * One row's place in every lookup a query decides on. `fields` is the set
 * ADR 0007 says may not leave memory: leaves and `ebb/*` values. A removable
 * user component is named in `components` but its value lives in the value
 * cache.
 *
 * `exists` and `deleted` are envelope facts about the row's place, never
 * residency inputs: a delete moves the place and leaves what the row carries
 * (#979, ADR 0007 decisions 1, 6, 7). Residency is not a field of the entry.
 */
export interface RowEntry {
  readonly id: string;
  /** The committed model; `""` while a placeholder has no model. */
  readonly model: string;
  /** Whether the row's create has been seen. */
  readonly exists: boolean;
  /** Whether the row is tombstoned. */
  readonly deleted: boolean;
  /** The tombstone's timestamp, or `null` while the row is live. */
  readonly deletedHlc: string | null;
  readonly createdHlc: string | null;
  readonly updatedHlc: string;
  readonly lastGsn: number;
  /** Components (`<model>/<field>`) the row carries, in field order. */
  readonly components: readonly string[];
  /** The declared version each carried component was materialized at. */
  readonly versions: Readonly<Record<string, number>>;
  /** Live `ebb/link` edges; empty for a tombstoned row. */
  readonly edges: readonly LinkEdge[];
  /** The live `ebb/membership` pair; `null` for a tombstoned row or no membership. */
  readonly membership: { readonly groupId: string; readonly entityId: string } | null;
  /** The values that stay: leaves and `ebb/*` components (see `isRemovable`). */
  readonly fields: Readonly<Record<string, FieldValue>>;
}

/**
 * ADR 0007: a value may leave memory when no filter or sort can read it, except
 * a system component. A filter never matches a map-shaped value and a sort
 * refuses one, so the shape is the whole rule for an app's components. The
 * `ebb/` prefix is consulted before the shape because `ebb/link` is a map and
 * its keys are the row index's adjacency: the prefix keeps a fifth system
 * component resident without a caller noticing.
 */
export const isRemovable = (component: string, value: FieldValue): boolean => {
  if (component.startsWith("ebb/")) return false;
  return isFieldMap(value);
};

/** The row's entry: every component it carries, and the values `isRemovable` keeps. */
export const entryOf = (row: Entity, versions: Readonly<Record<string, number>> = {}): RowEntry => {
  const components: string[] = [];
  const fields: Record<string, FieldValue> = {};
  const stamped: Record<string, number> = {};
  for (const [field, value] of Object.entries(row.data.fields)) {
    const component = fieldComponent(row.model, field);
    components.push(component);
    stamped[component] = versions[component] ?? 1;
    if (!isRemovable(component, value)) fields[field] = value;
  }

  const deleted = row.deleted_hlc !== null;
  const groupId = deleted ? null : systemValueString(row, "membership", "group_id");
  const entityId = deleted ? null : systemValueString(row, "membership", "entity_id");

  return {
    id: row.id,
    model: row.model,
    exists: row.exists,
    deleted,
    deletedHlc: row.deleted_hlc,
    createdHlc: row.created_hlc,
    updatedHlc: row.updated_hlc,
    lastGsn: row.last_gsn,
    components,
    versions: stamped,
    edges: deleted ? [] : linkEdges(row),
    membership: groupId === null || entityId === null ? null : { groupId, entityId },
    fields,
  };
};

/**
 * The carried set a write leaves. `entryOf` derives a whole row, and a row
 * states only the components it holds a value for, so a written row cannot
 * answer this: a removable value that left memory is carried without being
 * stated (ADR 0007 decision 7). The set is therefore the one the row already
 * carried, named against its current model, less the components `dropped`
 * names and plus whatever the write made the row state.
 *
 * A `drop` is the one write that removes a member, which is why it is passed in
 * rather than inferred from the row's silence. Order follows the previous set,
 * so a write to one component never renumbers the others.
 */
export const carriedAfterWrite = (
  previous: readonly string[],
  row: Entity,
  dropped: readonly string[],
): readonly string[] => {
  const droppedFields = new Set(dropped.map(componentField));
  const carried: string[] = [];
  for (const component of previous) {
    const field = componentField(component);
    if (droppedFields.has(field)) continue;
    const named = fieldComponent(row.model, field);
    if (!carried.includes(named)) carried.push(named);
  }
  for (const field of Object.keys(row.data.fields)) {
    const named = fieldComponent(row.model, field);
    if (droppedFields.has(field) || carried.includes(named)) continue;
    carried.push(named);
  }
  return carried;
};

/**
 * The row as the set a read is drawn from sees it: a tombstone is a value, so a
 * tombstoned row is not in the set even while the replica holds its row, and a
 * row no create has filed under a model yet belongs to none.
 */
export const sourceRow = (row: Entity | null): Entity | null =>
  row !== null && row.model !== "" && row.deleted_hlc === null ? row : null;

/** One live membership row: the pair it files and the row that files it. */
export interface MembershipRow {
  readonly membershipId: string;
  readonly groupId: string;
  readonly entityId: string;
}

/**
 * The in-memory lookups a query reads. Every read is deterministic and
 * ascending, and every lookup answers from entries rather than from values.
 *
 * The index owns one copy of each id, component/name string and edge relation;
 * the model and component-existence sets key by numeric handle and edge
 * adjacency keys by numeric relation and target handles (#989). `set` pools
 * the entry it is given, so the entry `get` answers with shares those strings
 * too. Membership maps key by pooled ids, which keeps their lookups direct.
 */
export interface RowIndex {
  get(id: string): RowEntry | undefined;
  /** Every entry, ascending by id. */
  entries(): readonly RowEntry[];
  idsOfModel(model: string): readonly string[];
  idsWithComponent(component: string): readonly string[];
  /** Distinct live sources of the edges under `(as, type, targetId)`, ascending. */
  edgeSources(as: string, type: string, targetId: string): readonly string[];
  /** Distinct live targets of the source row's edges under `(as, type)`, ascending. */
  edgeTargets(as: string, type: string, sourceId: string): readonly string[];
  /** Distinct live member ids of a group, ascending. */
  groupMembers(groupId: string): readonly string[];
  /** Distinct live group ids of an entity, ascending. */
  entityGroups(entityId: string): readonly string[];
  /**
   * Live membership rows, ascending by group then row id; `entityId` narrows
   * the answer to one entity's.
   */
  membershipRows(entityId?: string): readonly MembershipRow[];
  /** Pool `entry`, diff it against its previous version, and update every lookup. */
  set(entry: RowEntry): RowEntry;
  remove(id: string): void;
  clear(): void;
  /** Serialized bytes of the pools, derived maps and version stamps, for diagnostics. */
  bytes(): number;
}

const NUL = "\u0000";

const edgeRelation = (as: string, type: string): string => `${as}${NUL}${type}`;

const ascending = (values: Iterable<string>): string[] => [...values].sort();

const compareStrings = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const byGroupThenRow = (a: MembershipRow, b: MembershipRow): number =>
  a.groupId === b.groupId
    ? a.membershipId.localeCompare(b.membershipId)
    : a.groupId.localeCompare(b.groupId);

/**
 * A ref-counted string pool. Every place the index stores a handle retains it,
 * and withdrawing the row releases it, so an id no live row or edge references
 * leaves both the index and the pool.
 */
interface StringPool {
  retain(value: string): number;
  release(id: number): void;
  lookup(value: string): number | undefined;
  value(id: number): string;
  values(): readonly string[];
  active(): readonly (readonly [number, string])[];
  clear(): void;
}

const createStringPool = (): StringPool => {
  const byValue = new Map<string, number>();
  const values: (string | undefined)[] = [];
  const refs: number[] = [];
  const free: number[] = [];
  return {
    retain: (value) => {
      const existing = byValue.get(value);
      if (existing !== undefined) {
        refs[existing] = (refs[existing] ?? 0) + 1;
        return existing;
      }
      const id = free.pop() ?? values.length;
      values[id] = value;
      refs[id] = 1;
      byValue.set(value, id);
      return id;
    },
    release: (id) => {
      const remaining = (refs[id] ?? 0) - 1;
      if (remaining > 0) {
        refs[id] = remaining;
        return;
      }
      const value = values[id];
      if (value === undefined) return;
      byValue.delete(value);
      values[id] = undefined;
      refs[id] = 0;
      free.push(id);
    },
    lookup: (value) => byValue.get(value),
    value: (id) => values[id] as string,
    values: () => {
      const live: string[] = [];
      for (const value of values) {
        if (value !== undefined) live.push(value);
      }
      return live;
    },
    active: () => {
      const live: (readonly [number, string])[] = [];
      for (let id = 0; id < values.length; id += 1) {
        const value = values[id];
        if (value !== undefined) live.push([id, value] as const);
      }
      return live;
    },
    clear: () => {
      byValue.clear();
      values.length = 0;
      refs.length = 0;
      free.length = 0;
    },
  };
};

/** The membership maps one direction owns, mutated in place. Keys and values are pooled string ids. */
type Rows = Map<string, Map<string, string>>;

const addRow = (rows: Rows, key: string, id: string, value: string): void => {
  const under = rows.get(key);
  if (under === undefined) rows.set(key, new Map([[id, value]]));
  else under.set(id, value);
};

const removeRow = (rows: Rows, key: string, id: string): void => {
  const under = rows.get(key);
  if (under === undefined) return;
  under.delete(id);
  if (under.size === 0) rows.delete(key);
};

const addTo = (sets: Map<number, Set<number>>, key: number, id: number): void => {
  const ids = sets.get(key);
  if (ids === undefined) sets.set(key, new Set([id]));
  else ids.add(id);
};

const removeFrom = (sets: Map<number, Set<number>>, key: number, id: number): void => {
  const ids = sets.get(key);
  if (ids === undefined) return;
  ids.delete(id);
  if (ids.size === 0) sets.delete(key);
};

/** `(as, type)` edge relation → target id → source ids. */
type Edges = Map<number, Map<number, Set<number>>>;

const addEdge = (edges: Edges, relation: number, target: number, source: number): void => {
  const byTarget = edges.get(relation);
  if (byTarget === undefined) {
    edges.set(relation, new Map([[target, new Set([source])]]));
    return;
  }
  const sources = byTarget.get(target);
  if (sources === undefined) byTarget.set(target, new Set([source]));
  else sources.add(source);
};

const removeEdge = (edges: Edges, relation: number, target: number, source: number): void => {
  const byTarget = edges.get(relation);
  if (byTarget === undefined) return;
  const sources = byTarget.get(target);
  if (sources === undefined) return;
  sources.delete(source);
  if (sources.size === 0) byTarget.delete(target);
  if (byTarget.size === 0) edges.delete(relation);
};

const sortedNumbers = (values: Iterable<number>): number[] => [...values].sort((a, b) => a - b);

const sortedObject = <T>(entries: Iterable<readonly [number, T]>): Record<number, T> =>
  Object.fromEntries([...entries].sort(([a], [b]) => a - b));

/**
 * Build an empty index. A mutable object behind an immutable-by-convention
 * interface, the same shape the replica's other tables use.
 */
export const createRowIndex = (): RowIndex => {
  const ids = createStringPool();
  const names = createStringPool();
  /** Id handle → entry; an id only an edge targets has no entry. */
  const entryAt: (RowEntry | undefined)[] = [];
  const byModel = new Map<number, Set<number>>();
  const byComponent = new Map<number, Set<number>>();
  const sources: Edges = new Map();
  /** group id → membership row id → member entity id. */
  const groups: Rows = new Map();
  /** member entity id → membership row id → group id. */
  const entityGroups: Rows = new Map();
  const relations = new Map<string, number>();
  let nextRelation = 0;

  const relationOf = (as: string, type: string): number => {
    const key = edgeRelation(as, type);
    const existing = relations.get(key);
    if (existing !== undefined) return existing;
    const id = nextRelation;
    nextRelation += 1;
    relations.set(key, id);
    return id;
  };

  const idValues = (numbers: Iterable<number>): string[] => {
    const values = new Set<string>();
    for (const id of numbers) values.add(ids.value(id));
    return ascending(values);
  };

  const distinctValues = (rows: Map<string, string> | undefined): string[] =>
    ascending(new Set(rows?.values() ?? []));

  /**
   * Canonicalise `entry` against the index's pools so the entry returned and
   * every stored map share one string instance per id, name and relation. The
   * numeric handles are returned beside it so contribution need not look them
   * up again.
   */
  const poolEntry = (entry: RowEntry) => {
    const id = ids.retain(entry.id);
    const model = names.retain(entry.model);
    const componentHandles = entry.components.map((component) => names.retain(component));
    const components = componentHandles.map((handle) => names.value(handle));
    const versions: Record<string, number> = {};
    for (const [component, version] of Object.entries(entry.versions)) {
      versions[names.value(names.retain(component))] = version;
    }
    const targetHandles: number[] = [];
    const edges: LinkEdge[] = entry.edges.map((edge) => {
      const as = names.value(names.retain(edge.as));
      const type = names.value(names.retain(edge.type));
      const target = ids.retain(edge.targetId);
      targetHandles.push(target);
      return { as, type, targetId: ids.value(target) };
    });
    let membership: RowEntry["membership"] = null;
    if (entry.membership !== null) {
      const groupId = ids.retain(entry.membership.groupId);
      const entityId = ids.retain(entry.membership.entityId);
      membership = { groupId: ids.value(groupId), entityId: ids.value(entityId) };
    }
    return {
      entry: {
        ...entry,
        id: ids.value(id),
        model: names.value(model),
        components,
        versions,
        edges,
        membership,
      },
      id,
      model,
      components: componentHandles,
      targets: targetHandles,
    };
  };

  const contribute = (
    entry: RowEntry,
    handles: {
      id: number;
      model: number;
      components: readonly number[];
      targets: readonly number[];
    },
  ): void => {
    addTo(byModel, handles.model, handles.id);
    for (const component of handles.components) addTo(byComponent, component, handles.id);
    if (entry.deleted) return;
    entry.edges.forEach((edge, index) => {
      const target = handles.targets[index];
      if (target !== undefined)
        addEdge(sources, relationOf(edge.as, edge.type), target, handles.id);
    });
    if (entry.membership !== null) {
      addRow(groups, entry.membership.groupId, entry.id, entry.membership.entityId);
      addRow(entityGroups, entry.membership.entityId, entry.id, entry.membership.groupId);
    }
  };

  const withdraw = (entry: RowEntry): void => {
    const id = ids.lookup(entry.id);
    if (id === undefined) return;
    const model = names.lookup(entry.model);
    if (model !== undefined) removeFrom(byModel, model, id);
    const componentIds = entry.components.map((component) => names.lookup(component));
    for (const named of componentIds) {
      if (named !== undefined) removeFrom(byComponent, named, id);
    }
    const versionIds = Object.keys(entry.versions).map((component) => names.lookup(component));
    const edgeIds = entry.edges.map((edge) => ({
      relation: relations.get(edgeRelation(edge.as, edge.type)),
      target: ids.lookup(edge.targetId),
      as: names.lookup(edge.as),
      type: names.lookup(edge.type),
    }));
    for (const edge of edgeIds) {
      if (edge.relation !== undefined && edge.target !== undefined) {
        removeEdge(sources, edge.relation, edge.target, id);
      }
    }
    for (const edge of entry.edges) {
      const relation = relations.get(edgeRelation(edge.as, edge.type));
      if (relation !== undefined && !sources.has(relation)) {
        relations.delete(edgeRelation(edge.as, edge.type));
      }
    }
    const membership =
      entry.membership === null
        ? null
        : {
            group: ids.lookup(entry.membership.groupId),
            entity: ids.lookup(entry.membership.entityId),
          };
    if (entry.membership !== null && membership !== null) {
      removeRow(groups, entry.membership.groupId, entry.id);
      removeRow(entityGroups, entry.membership.entityId, entry.id);
    }

    if (model !== undefined) names.release(model);
    ids.release(id);
    for (const named of componentIds) {
      if (named !== undefined) names.release(named);
    }
    for (const named of versionIds) {
      if (named !== undefined) names.release(named);
    }
    for (const edge of edgeIds) {
      if (edge.as !== undefined) names.release(edge.as);
      if (edge.type !== undefined) names.release(edge.type);
      if (edge.target !== undefined) ids.release(edge.target);
    }
    if (membership?.group !== undefined) ids.release(membership.group);
    if (membership?.entity !== undefined) ids.release(membership.entity);
  };

  const setShape = (sets: Map<number, Set<number>>): Record<number, number[]> =>
    sortedObject([...sets].map(([key, numbers]) => [key, sortedNumbers(numbers)] as const));

  const rowsShape = (rows: Rows): Record<string, Record<string, string>> =>
    Object.fromEntries(
      [...rows]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, under]) => [
          key,
          Object.fromEntries([...under].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
        ]),
    );

  const edgesShape = (): Record<number, Record<number, number[]>> =>
    sortedObject(
      [...sources].map(
        ([relation, byTarget]) =>
          [
            relation,
            sortedObject(
              [...byTarget].map(([target, from]) => [target, sortedNumbers(from)] as const),
            ),
          ] as const,
      ),
    );

  const versionsShape = (): Record<number, Record<number, number>> => {
    const shape: Record<number, Record<number, number>> = {};
    for (const [id] of ids.active()) {
      const entry = entryAt[id];
      if (entry === undefined) continue;
      const stamped: Record<number, number> = {};
      for (const [component, version] of Object.entries(entry.versions)) {
        const named = names.lookup(component);
        if (named !== undefined) stamped[named] = version;
      }
      if (Object.keys(stamped).length > 0) shape[id] = stamped;
    }
    return shape;
  };

  return {
    get: (id) => {
      const numeric = ids.lookup(id);
      return numeric === undefined ? undefined : entryAt[numeric];
    },
    entries: () => {
      const pairs: (readonly [string, RowEntry])[] = [];
      for (const [id, value] of ids.active()) {
        const entry = entryAt[id];
        if (entry !== undefined) pairs.push([value, entry] as const);
      }
      pairs.sort(([a], [b]) => compareStrings(a, b));
      return pairs.map(([, entry]) => entry);
    },
    idsOfModel: (model) => {
      const named = names.lookup(model);
      return named === undefined ? [] : idValues(byModel.get(named) ?? []);
    },
    idsWithComponent: (component) => {
      const named = names.lookup(component);
      return named === undefined ? [] : idValues(byComponent.get(named) ?? []);
    },
    edgeSources: (as, type, targetId) => {
      const relation = relations.get(edgeRelation(as, type));
      const target = ids.lookup(targetId);
      if (relation === undefined || target === undefined) return [];
      return idValues(sources.get(relation)?.get(target) ?? []);
    },
    edgeTargets: (as, type, sourceId) => {
      const source = ids.lookup(sourceId);
      const entry = source === undefined ? undefined : entryAt[source];
      if (entry === undefined) return [];
      const targets = entry.edges
        .filter((edge) => edge.as === as && edge.type === type)
        .map((edge) => edge.targetId);
      return ascending(new Set(targets));
    },
    groupMembers: (groupId) => distinctValues(groups.get(groupId)),
    entityGroups: (entityId) => distinctValues(entityGroups.get(entityId)),
    membershipRows: (entityId) => {
      if (entityId !== undefined) {
        return [...(entityGroups.get(entityId) ?? new Map())]
          .map(([membershipId, groupId]) => ({ membershipId, groupId, entityId }))
          .sort(byGroupThenRow);
      }
      const rows: MembershipRow[] = [];
      for (const [groupId, members] of groups) {
        for (const [membershipId, memberId] of members) {
          rows.push({ membershipId, groupId, entityId: memberId });
        }
      }
      return rows.sort(byGroupThenRow);
    },
    set: (entry) => {
      const previousId = ids.lookup(entry.id);
      if (previousId !== undefined) {
        const previous = entryAt[previousId];
        if (previous !== undefined) {
          entryAt[previousId] = undefined;
          withdraw(previous);
        }
      }
      const pooled = poolEntry(entry);
      entryAt[pooled.id] = pooled.entry;
      contribute(pooled.entry, pooled);
      return pooled.entry;
    },
    remove: (id) => {
      const numeric = ids.lookup(id);
      if (numeric === undefined) return;
      const previous = entryAt[numeric];
      if (previous === undefined) return;
      entryAt[numeric] = undefined;
      withdraw(previous);
    },
    clear: () => {
      entryAt.length = 0;
      byModel.clear();
      byComponent.clear();
      sources.clear();
      groups.clear();
      entityGroups.clear();
      relations.clear();
      nextRelation = 0;
      ids.clear();
      names.clear();
    },
    bytes: () => {
      const shapeBytes = (shape: Readonly<Record<string, unknown>>): number =>
        Object.keys(shape).length === 0 ? 0 : jsonBytes(shape);
      const poolShape: Record<string, unknown> = {};
      const idStrings = ids.values();
      const nameStrings = names.values();
      if (idStrings.length > 0) poolShape.ids = idStrings;
      if (nameStrings.length > 0) poolShape.names = nameStrings;
      if (relations.size > 0) poolShape.relations = [...relations.keys()].sort();
      return (
        shapeBytes(poolShape) +
        shapeBytes(setShape(byModel)) +
        shapeBytes(setShape(byComponent)) +
        shapeBytes(edgesShape()) +
        shapeBytes(rowsShape(groups)) +
        shapeBytes(rowsShape(entityGroups)) +
        shapeBytes(versionsShape())
      );
    },
  };
};
