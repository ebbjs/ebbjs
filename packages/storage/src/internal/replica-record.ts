import type { FieldValue } from "@ebbjs/core";
import type { RowEntry } from "../replica/row-index";
import type { ReplicaRecord } from "../types/replica-store";
import { adoptMapFields, toWireMapFields } from "./map-field";

/**
 * The record shape this build writes. A record written by another format reads
 * as absent, so a shape change cannot smuggle a stale base into the replica.
 *
 * 8 replaces the full-row `entities` set with the row list — one `RowEntry` per
 * row, each carrying its own component versions — and drops the record-level
 * `componentVersions` map with it (#977). A format 7 record is a set of row
 * bodies, so it cannot answer the row-list shape and cannot be read out of one:
 * the epic discards old snapshots rather than migrating them, and the client
 * replays the Action log and the row store instead.
 *
 * 7 drops a pre-#943 record from the fast path. Format 6 could omit a row's
 * lazily-loaded components and name them in `notResident`; nothing on the row
 * said it was partial, and this build has no such map. Reading one would have
 * adopted a partial row as whole, so the client replays the Action log instead.
 */
export const REPLICA_RECORD_FORMAT = 8;

const isNonNegativeInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0;

/** A positive integer version stamp, or `false` for anything else. */
const isVersion = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 1;

/** A bare object: an entry, a version map, or a field envelope. */
const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A row's creation or tombstone time is a packed HLC string, or `null`. */
const isHlcOrNull = (value: unknown): value is string | null =>
  value === null || typeof value === "string";

const isStringArray = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

const isVersionRecord = (value: unknown): value is Readonly<Record<string, number>> =>
  isPlainObject(value) && Object.values(value).every(isVersion);

const isEdge = (value: unknown): boolean =>
  isPlainObject(value) &&
  typeof value.as === "string" &&
  typeof value.type === "string" &&
  typeof value.targetId === "string";

const isMembership = (value: unknown): boolean =>
  value === null ||
  (isPlainObject(value) && typeof value.groupId === "string" && typeof value.entityId === "string");

/** Every value is a leaf or a map envelope, so a field is never a bare scalar. */
const isFieldRecord = (value: unknown): value is Readonly<Record<string, FieldValue>> =>
  isPlainObject(value) && Object.values(value).every(isPlainObject);

/**
 * One row's index entry, structurally whole: identity, existence bits, the
 * carried component names and their versions, edges, membership, and the
 * always-resident field values. A key the entry does not need is ignored; a
 * key it needs in the wrong shape rejects the whole record.
 */
const isEntryShape = (value: unknown): value is RowEntry => {
  if (!isPlainObject(value)) return false;
  if (typeof value.id !== "string" || typeof value.model !== "string") return false;
  if (typeof value.exists !== "boolean" || typeof value.deleted !== "boolean") return false;
  if (!isHlcOrNull(value.deletedHlc) || !isHlcOrNull(value.createdHlc)) return false;
  if (typeof value.updatedHlc !== "string") return false;
  if (!isNonNegativeInteger(value.lastGsn)) return false;
  if (!isStringArray(value.components)) return false;
  if (!isVersionRecord(value.versions)) return false;
  if (!Array.isArray(value.edges) || !value.edges.every(isEdge)) return false;
  if (!isMembership(value.membership)) return false;
  return isFieldRecord(value.fields);
};

/**
 * A record is readable only when it names a format this build understands
 * and is structurally whole. Anything else — a bad format, a negative or
 * fractional watermark, a non-array row list, or a malformed entry — reads as
 * absent, so load falls back to full replay.
 */
export const isValidReplicaRecord = (value: unknown): value is ReplicaRecord => {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Partial<ReplicaRecord>;
  if (record.format !== REPLICA_RECORD_FORMAT) return false;
  if (!isNonNegativeInteger(record.position)) return false;
  if (!isNonNegativeInteger(record.revision)) return false;
  if (!Array.isArray(record.entries)) return false;
  return record.entries.every(isEntryShape);
};

/**
 * Apply `transform` to every entry's field record, copying only when one
 * changed, so an untouched record keeps its identity.
 */
const withEntryFields = (
  record: ReplicaRecord,
  transform: (fields: Record<string, FieldValue>) => Record<string, FieldValue>,
): ReplicaRecord => {
  let entries: RowEntry[] | undefined;
  record.entries.forEach((entry, index) => {
    const fields = transform(entry.fields as Record<string, FieldValue>);
    if (fields === entry.fields) return;
    if (entries === undefined) entries = [...record.entries];
    entries[index] = { ...entry, fields };
  });
  return entries === undefined ? record : { ...record, entries };
};

/**
 * The `toWire` side of the record boundary: flatten every sharded map field
 * back to the plain wire record before the record crosses into a store or a
 * feed. The containers are a resident layout, not a payload — a structured
 * clone cannot carry one — so a record is plain data by the time it is saved.
 */
export const toWireReplicaRecord = (record: ReplicaRecord): ReplicaRecord =>
  withEntryFields(record, toWireMapFields);

/**
 * The `fromWire` side: adopt a loaded record's large map fields as resident
 * containers again, so the replica installs the shape its merge path expects.
 */
export const adoptReplicaRecord = (record: ReplicaRecord): ReplicaRecord =>
  withEntryFields(record, adoptMapFields);
