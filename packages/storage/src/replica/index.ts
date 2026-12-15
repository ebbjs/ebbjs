export { entityFromMeta } from "../internal/component-store";
export { applyUpdate, applyEntityAction } from "../internal/materialize";
export { REPLICA_RECORD_FORMAT } from "../internal/replica-record";
export { contentChanged } from "./content-changed";
export { MissingComponentError } from "./missing-component-error";
export { createResidency, DEFAULT_RESIDENCY_TTL_MS, residencyTtlOf, unrefTimer } from "./residency";
export type {
  ComponentResidencyStats,
  Residency,
  ResidencyKey,
  ResidencyOptions,
  ResidencyStats,
  ResidencyTimers,
  Release,
} from "./residency";
export { DEFAULT_JOURNAL_CAPACITY, createReplica } from "./replica";
export type { MembershipRow, RowEntry } from "./row-index";
export { jsonBytes, utf8Bytes } from "./size";
export type {
  ChangeDelta,
  ChangeEdge,
  ContentChange,
  MembershipChange,
  MembershipQuery,
  MembershipSide,
  MembershipTransition,
  Replica,
  ReplicaBytes,
  ReplicaChange,
  ReplicaOptions,
  ReplicaStats,
  RelationshipQuery,
  Revision,
} from "./types";
