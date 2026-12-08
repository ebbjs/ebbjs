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
  /** Diff `entry` against its previous version and update every lookup. */
  set(entry: RowEntry): void;
  remove(id: string): void;
  clear(): void;
  /** Serialized bytes of the derived maps, for diagnostics. */
  bytes(): number;
}

const NUL = "\u0000";

const edgeKey = (as: string, type: string, targetId: string): string =>
  `${as}${NUL}${type}${NUL}${targetId}`;

const ascending = (values: Iterable<string>): string[] => [...values].sort();

const byGroupThenRow = (a: MembershipRow, b: MembershipRow): number =>
  a.groupId === b.groupId
    ? a.membershipId.localeCompare(b.membershipId)
    : a.groupId.localeCompare(b.groupId);

/** The entry-keyed maps one direction owns, mutated in place. */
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

const distinctValues = (rows: Map<string, string> | undefined): string[] =>
  ascending(new Set(rows?.values() ?? []));

const addTo = (sets: Map<string, Set<string>>, key: string, id: string): void => {
  const ids = sets.get(key);
  if (ids === undefined) sets.set(key, new Set([id]));
  else ids.add(id);
};

const removeFrom = (sets: Map<string, Set<string>>, key: string, id: string): void => {
  const ids = sets.get(key);
  if (ids === undefined) return;
  ids.delete(id);
  if (ids.size === 0) sets.delete(key);
};

/**
 * Build an empty index. A mutable object behind an immutable-by-convention
 * interface, the same shape the replica's other tables use.
 */
export const createRowIndex = (): RowIndex => {
  const entries = new Map<string, RowEntry>();
  const byModel = new Map<string, Set<string>>();
  const byComponent = new Map<string, Set<string>>();
  /** `(as, type, target)` → source row id → source row id. */
  const sources: Rows = new Map();
  /** group id → membership row id → member entity id. */
  const groups: Rows = new Map();
  /** member entity id → membership row id → group id. */
  const entityGroups: Rows = new Map();

  const contribute = (entry: RowEntry): void => {
    addTo(byModel, entry.model, entry.id);
    for (const component of entry.components) addTo(byComponent, component, entry.id);
    if (entry.deleted) return;
    for (const edge of entry.edges) {
      addRow(sources, edgeKey(edge.as, edge.type, edge.targetId), entry.id, entry.id);
    }
    if (entry.membership !== null) {
      addRow(groups, entry.membership.groupId, entry.id, entry.membership.entityId);
      addRow(entityGroups, entry.membership.entityId, entry.id, entry.membership.groupId);
    }
  };

  const withdraw = (entry: RowEntry): void => {
    removeFrom(byModel, entry.model, entry.id);
    for (const component of entry.components) removeFrom(byComponent, component, entry.id);
    for (const edge of entry.edges) {
      removeRow(sources, edgeKey(edge.as, edge.type, edge.targetId), entry.id);
    }
    if (entry.membership !== null) {
      removeRow(groups, entry.membership.groupId, entry.id);
      removeRow(entityGroups, entry.membership.entityId, entry.id);
    }
  };

  return {
    get: (id) => entries.get(id),
    entries: () => ascending(entries.keys()).map((id) => entries.get(id) as RowEntry),
    idsOfModel: (model) => ascending(byModel.get(model) ?? []),
    idsWithComponent: (component) => ascending(byComponent.get(component) ?? []),
    edgeSources: (as, type, targetId) => distinctValues(sources.get(edgeKey(as, type, targetId))),
    edgeTargets: (as, type, sourceId) => {
      const entry = entries.get(sourceId);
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
      const previous = entries.get(entry.id);
      if (previous !== undefined) withdraw(previous);
      entries.set(entry.id, entry);
      contribute(entry);
    },
    remove: (id) => {
      const previous = entries.get(id);
      if (previous === undefined) return;
      withdraw(previous);
      entries.delete(id);
    },
    clear: () => {
      entries.clear();
      byModel.clear();
      byComponent.clear();
      sources.clear();
      groups.clear();
      entityGroups.clear();
    },
    bytes: () => {
      const sizeOf = (rows: Map<string, unknown>): number => {
        if (rows.size === 0) return 0;
        return jsonBytes(Object.fromEntries(rows));
      };
      const idsOf = (sets: Map<string, Set<string>>): Map<string, string[]> =>
        new Map([...sets].map(([key, ids]) => [key, ascending(ids)]));
      const rowsOf = (rows: Rows): Map<string, Record<string, string>> =>
        new Map([...rows].map(([key, under]) => [key, Object.fromEntries(under)]));
      return (
        sizeOf(idsOf(byModel)) +
        sizeOf(idsOf(byComponent)) +
        sizeOf(rowsOf(sources)) +
        sizeOf(rowsOf(groups)) +
        sizeOf(rowsOf(entityGroups))
      );
    },
  };
};
