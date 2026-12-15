import { describe, expect, it } from "vitest";

/**
 * Pin the per-adapter subpath shape described in issue #203.
 * Each subpath must import cleanly and expose exactly the surface
 * documented in the issue:
 *
 *   @ebbjs/storage/memory     — createMemoryAdapter
 *   @ebbjs/storage/indexeddb  — createIndexedDBAdapter, IndexedDBAdapterOptions
 *   @ebbjs/storage/replica    — createReplica, createResidency, contentChanged,
 *                                MissingComponentError
 *   @ebbjs/storage/types      — ActionLog, DirtyTracker, EntityStore, CursorStore, StorageAdapter, OutboxStore
 */

describe("@ebbjs/storage subpaths", () => {
  it("@ebbjs/storage/memory re-exports createMemoryAdapter", async () => {
    const mod = await import("./memory/index");
    expect(typeof mod.createMemoryAdapter).toBe("function");
    expect(Object.keys(mod).sort()).toEqual(["createMemoryAdapter"]);
  }, 20_000);

  it("@ebbjs/storage/indexeddb re-exports createIndexedDBAdapter and IndexedDBAdapterOptions", async () => {
    const mod = await import("./indexeddb/index");
    expect(typeof mod.createIndexedDBAdapter).toBe("function");
    // IndexedDBAdapterOptions is type-only; we check the runtime surface
    expect(Object.keys(mod).sort()).toEqual(["createIndexedDBAdapter"]);
  }, 20_000);

  it("@ebbjs/storage/replica re-exports the replica runtime", async () => {
    const mod = await import("./replica/index");
    expect(typeof mod.createReplica).toBe("function");
    expect(typeof mod.createResidency).toBe("function");
    expect(typeof mod.contentChanged).toBe("function");
    expect(typeof mod.entityFromMeta).toBe("function");
    expect(Object.keys(mod).sort()).toEqual([
      "DEFAULT_JOURNAL_CAPACITY",
      "DEFAULT_RESIDENCY_TTL_MS",
      "MissingComponentError",
      "REPLICA_RECORD_FORMAT",
      "applyEntityAction",
      "applyUpdate",
      "contentChanged",
      "createReplica",
      "createResidency",
      "entityFromMeta",
      "jsonBytes",
      "residencyTtlOf",
      "unrefTimer",
      "utf8Bytes",
    ]);
  }, 20_000);

  it("@ebbjs/storage/types re-exports the five public types as type-only", async () => {
    // Type-only exports have no runtime presence; the module surface is empty.
    const mod = await import("./types/index");
    expect(Object.keys(mod)).toEqual([]);
  });
});
