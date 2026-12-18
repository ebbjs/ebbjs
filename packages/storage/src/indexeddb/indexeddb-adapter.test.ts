import { describe, expect, it, vi } from "vitest";
import { makeHlc } from "@ebbjs/core";
import type { ConflictSubjectState, OutboxConflict } from "../types/outbox-store";
import type { StorageAdapter } from "../types/storage-adapter";
import { defineAdapterTests } from "../testing/adapter.test-suite";
import {
  HLC_BASE,
  buildDeletedTodoEntity,
  buildOutboxConflict,
  buildPatchAction,
  buildPutAction,
  buildTodoEntity,
} from "../testing/fixtures";
import { createIndexedDBAdapter, type IndexedDBAdapterOptions } from "./indexeddb-adapter";

/**
 * Each test gets a uniquely-named IndexedDB database so they cannot
 * collide with one another. fake-indexeddb (loaded via test-setup.ts)
 * installs the API on globalThis; happy-dom supplies the surrounding
 * DOM globals.
 */
let adapterCount = 0;

const factory = async (): Promise<StorageAdapter> => {
  const dbName = `ebb-adapter-${Date.now()}-${++adapterCount}`;
  const options: IndexedDBAdapterOptions = { dbName };
  return createIndexedDBAdapter(options);
};

defineAdapterTests({
  name: "IndexedDB",
  factory,
  atomicAppend: true,
});

describe("IndexedDB append transaction (#1069)", () => {
  it("appends the log entry, rows, indices and applied position in one readwrite transaction", async () => {
    const adapter = await factory();
    const opened: { stores: string[]; mode: IDBTransactionMode }[] = [];
    const transaction = IDBDatabase.prototype.transaction;
    const spy = vi.spyOn(IDBDatabase.prototype, "transaction").mockImplementation(function (
      this: IDBDatabase,
      ...args: Parameters<IDBDatabase["transaction"]>
    ) {
      const [stores, mode] = args;
      opened.push({
        stores: typeof stores === "string" ? [stores] : [...stores],
        mode: typeof mode === "string" ? mode : "readonly",
      });
      return transaction.apply(this, args);
    });
    try {
      await adapter.actions.append(buildPutAction());
      await adapter.actions.appendMany([buildPutAction(), buildPatchAction()]);
    } finally {
      spy.mockRestore();
    }

    // One unit per queued append, not a separate transaction for the log
    // append, the watermark read, any tail repair or the row writes.
    expect(opened).toHaveLength(2);
    for (const tx of opened) {
      expect(tx.mode).toBe("readwrite");
      expect([...tx.stores].sort()).toEqual([
        "actions",
        "components",
        "relationships",
        "rows",
        "sequence",
      ]);
    }
  });

  it("rolls back the log entry, rows and applied position when the component write fails", async () => {
    const adapter = await factory();
    const write = vi
      .spyOn(adapter.entities, "writeComponents")
      .mockRejectedValueOnce(new Error("write failed"));

    await expect(adapter.actions.append(buildPutAction())).rejects.toThrow("write failed");
    write.mockRestore();

    expect(await adapter.actions.lastPosition()).toBe(0);
    expect(await adapter.actions.getAll()).toEqual([]);
    expect(await adapter.entities.appliedPosition()).toBe(0);
    expect(await adapter.entities.rowMeta("todo_1")).toBeNull();
  });

  it("reads the applied position inside the write transaction rather than through a separate read", async () => {
    const adapter = await factory();
    const applied = vi.spyOn(adapter.entities, "appliedPosition");
    try {
      await adapter.actions.append(buildPutAction());
    } finally {
      applied.mockRestore();
    }

    expect(applied).not.toHaveBeenCalled();
    expect(await adapter.entities.appliedPosition()).toBe(1);
  });

  it("repairs a log ahead of the store left by a pre-transaction append", async () => {
    const adapter = await factory();
    await adapter.actions.append(buildPutAction());
    // An upgraded store written before #1069 can hold a log entry whose rows
    // and watermark never landed.
    await adapter.entities.reset();

    await adapter.actions.append(buildPatchAction());

    expect(await adapter.entities.appliedPosition()).toBe(2);
    expect(await adapter.entities.rowMeta("todo_1")).toMatchObject({ exists: true });
    expect(await adapter.entities.readComponent("todo_1", "todo/title")).toMatchObject({
      value: "Updated",
      update_id: "u_2_title",
    });
  });
});

describe("IndexedDB adapter persistence", () => {
  it("round-trips a conflict payload's populated, null, and tombstoned subjectStates", async () => {
    const dbName = `ebb-adapter-reload-${Date.now()}-${++adapterCount}`;
    const subjectStates: readonly ConflictSubjectState[] = [
      // Both sides materialized, the common case.
      {
        subjectId: "todo_1",
        model: "todo",
        before: buildTodoEntity("todo_1", "mine", makeHlc(HLC_BASE)),
        after: buildTodoEntity("todo_1", "theirs", makeHlc(HLC_BASE, 1)),
      },
      // `before: null` — a patch or delete whose base row was never cached.
      {
        subjectId: "todo_2",
        model: "todo",
        before: null,
        after: buildTodoEntity("todo_2", "theirs", makeHlc(HLC_BASE, 1)),
      },
      // The missed window deleted the row, so `after` is a tombstone.
      {
        subjectId: "todo_3",
        model: "todo",
        before: buildTodoEntity("todo_3", "mine", makeHlc(HLC_BASE)),
        after: buildDeletedTodoEntity("todo_3", "mine", makeHlc(HLC_BASE, 1)),
      },
      // `after: null` is in the payload type even though detection does
      // not produce it: storage round-trips whatever the type permits,
      // not only today's producer output.
      {
        subjectId: "todo_4",
        model: "todo",
        before: buildTodoEntity("todo_4", "mine", makeHlc(HLC_BASE)),
        after: null,
      },
    ];
    const conflict: OutboxConflict = {
      ...buildOutboxConflict(),
      subjects: subjectStates.map((state) => state.subjectId),
      subjectStates,
    };
    const entry = {
      action: buildPutAction(),
      status: "conflicted" as const,
      enqueuedAtHlc: buildPutAction().hlc,
      basedOnGsn: 0,
      conflict,
    };

    const first = await createIndexedDBAdapter({ dbName });
    await first.outbox.put(entry);

    const reopened = await createIndexedDBAdapter({ dbName });

    expect(await reopened.outbox.get(entry.action.id)).toEqual(entry);
  });
});
