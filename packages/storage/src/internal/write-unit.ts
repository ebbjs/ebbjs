import type { Action } from "@ebbjs/core";
import type { ActionLog, AppendOptions, LoggedAction } from "../types/action-log";
import type { ComponentWrite, EntityStore, WriteComponentsOptions } from "../types/entity-store";

/**
 * One queued write the adapter commits as a whole. `scope` is the
 * adapter-owned handle its stores read; only the adapter that opened the unit
 * interprets it, and the shared pipeline passes it through untouched. The
 * unit's `appliedPosition` and `readTail` reads and its store writes run inside
 * that scope, which on IndexedDB is one readwrite transaction. The memory
 * adapter's unit has no scope and its steps are ordered by the write queue
 * alone.
 */
export interface WriteUnit<TScope> {
  readonly scope: TScope | undefined;
  appliedPosition(): Promise<number>;
  readTail(afterPosition: number): Promise<readonly LoggedAction[]>;
  commit(): Promise<void>;
  abort(): Promise<void>;
}

export type OpenWriteUnit<TScope> = () => WriteUnit<TScope>;

/** The ActionLog operations a write unit can run in its own scope. */
export interface ScopedActionLog<TScope> extends ActionLog {
  append(action: Action, options?: AppendOptions, unit?: WriteUnit<TScope>): Promise<LoggedAction>;
  appendMany(
    actions: readonly Action[],
    options?: AppendOptions,
    unit?: WriteUnit<TScope>,
  ): Promise<readonly LoggedAction[]>;
  readTail(afterPosition: number, unit?: WriteUnit<TScope>): Promise<readonly LoggedAction[]>;
}

/** The EntityStore operations a write unit can run in its own scope. */
export interface ScopedEntityStore<TScope> extends EntityStore {
  writeComponents(
    writes: readonly ComponentWrite[],
    options?: WriteComponentsOptions,
    unit?: WriteUnit<TScope>,
  ): Promise<void>;
}
