/**
 * `@ebbjs/storage/types` subpath entry.
 *
 * Exposes the shared adapter interfaces. Type-only — this entry
 * has no runtime surface (every export is a TypeScript type), so
 * importing from it adds zero bytes to a consumer's bundle.
 */
export type { ActionLog, AppendOptions, LoggedAction } from "./action-log";
export type {
  ComponentWrite,
  EntityStore,
  MembershipLink,
  RebuildRowsOptions,
  RebuiltRows,
  RelationshipIndexQuery,
  RowMeta,
  VersionOf,
  WriteComponentsOptions,
} from "./entity-store";
export type { CursorRecord, CursorStore, SeedMarker } from "./cursor-store";
export type { ReplicaRecord } from "./replica-record";
export type {
  ChangeDelta,
  ChangeEdge,
  ContentChange,
  MembershipChange,
  MembershipQuery,
  MembershipSide,
  MembershipTransition,
  Replica,
  ReplicaChange,
  ReplicaOptions,
  ReplicaStats,
  RelationshipQuery,
  Revision,
} from "../replica/types";
export type {
  ConflictHold,
  ConflictRemoteAction,
  OutboxEntry,
  OutboxStatus,
  OutboxStore,
  OutboxConflict,
  ConflictSide,
  ConflictSlot,
  ConflictSubjectState,
} from "./outbox-store";
export type {
  BaseRead,
  BaseRepairOptions,
  ReadBaseOptions,
  StorageAdapter,
} from "./storage-adapter";
