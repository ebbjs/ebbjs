/**
 * Unit tests for the reactive query results (#512).
 *
 * The results view is keyed by the lowered query, derives a result's status
 * from the replica's revision, and invalidates on components: a replica change
 * re-runs only entries whose read set it touches. A re-run that produces an
 * equal result does not notify.
 */

import { describe, expect, it, vi } from "vitest";
import { componentName, makeHlc, type Entity, type FieldValue, type Update } from "@ebbjs/core";
import { createReplica } from "@ebbjs/storage/replica";

import { createQueryResults, type QuerySource } from "../query-results";
import { createSubscriptionRegistry, type SubscriptionRegistry } from "../subscriptions";
import { EBB_COMPONENTS } from "@ebbjs/core";
import { flushTasks, isPlatformModel, linkAction, rowComponents, waitFor } from "../test-utils";
import { emptyQuery, type Query } from "../query";
import { planQuery } from "../query-plan";
import { queryResultKey, selectionReadComponents, structuralReads } from "../selection";

const todoQuery = (): Query => emptyQuery("todo");

// The fixture row's leaf is old, so any write the tests make wins the merge.
const row = (id: string, title = id): Entity => ({
  id,
  model: "todo",
  data: { fields: { title: { value: title, update_id: `u_${id}`, hlc: makeHlc(0) } } },
  exists: true,
  created_hlc: "1",
  updated_hlc: "1",
  deleted_hlc: null,
  last_gsn: 1,
});

let gsn = 0;

const ingest = (
  replica: ReturnType<typeof createReplica>,
  type: string,
  id: string,
  title = id,
  method: "merge" | "replace" = "replace",
): void => {
  gsn += 1;
  const components = isPlatformModel(type)
    ? [[EBB_COMPONENTS[type], { value: {}, update_id: `u_${gsn}`, hlc: makeHlc(gsn) }] as const]
    : Object.entries(row(id, title).data.fields).map(
        ([field, value]) => [componentName(type, field), value] as const,
      );
  replica.ingest(
    { id: `a_${gsn}`, actor_id: "a", hlc: makeHlc(gsn), gsn, updates: [] },
    components.map(([component, value]) => ({
      id: `u_${gsn}_${component}`,
      subject_id: id,
      component,
      method,
      data: value,
    })),
    gsn,
  );
};

/** Write the named components in one action, so the journal reports exactly them. */
const write = (
  replica: ReturnType<typeof createReplica>,
  id: string,
  type: string,
  fields: Record<string, unknown>,
): void => {
  gsn += 1;
  replica.ingest(
    { id: `a_${gsn}`, actor_id: "a", hlc: makeHlc(gsn), gsn, updates: [] },
    rowComponents(type, fields).map(
      ([component, value]): Update => ({
        id: `u_${gsn}_${component}`,
        subject_id: id,
        component,
        method: "replace" as const,
        data: { value, update_id: `u_${gsn}`, hlc: makeHlc(gsn) } as FieldValue,
      }),
    ),
    gsn,
  );
};

/** Detach one component; the row survives with its siblings. */
/** Merge one edge key onto its source row. */
const writeLink = (
  replica: ReturnType<typeof createReplica>,
  sourceId: string,
  as: string,
  type: string,
  targetId: string,
): void => {
  gsn += 1;
  const action = linkAction({
    id: `a_${gsn}`,
    hlc: makeHlc(gsn),
    gsn,
    sourceId,
    edges: [{ as, type, targetId }],
  });
  replica.ingest(action, action.updates, gsn);
};

const detach = (
  replica: ReturnType<typeof createReplica>,
  id: string,
  type: string,
  field: string,
): void => {
  gsn += 1;
  replica.ingest(
    { id: `a_${gsn}`, actor_id: "a", hlc: makeHlc(gsn), gsn, updates: [] },
    [
      {
        id: `u_${gsn}`,
        subject_id: id,
        component: componentName(type, field),
        method: "drop",
        data: null,
      },
    ],
    gsn,
  );
};

/** Tombstone a row; a delete names no component. */
const remove = (replica: ReturnType<typeof createReplica>, id: string): void => {
  gsn += 1;
  replica.ingest(
    { id: `a_${gsn}`, actor_id: "a", hlc: makeHlc(gsn), gsn, updates: [] },
    [{ id: `u_${gsn}`, subject_id: id, method: "delete", data: null }],
    gsn,
  );
};

const sourceWith = <T>(rows: () => readonly T[]): QuerySource<T> & { runs: number } => {
  const source = {
    runs: 0,
    ready: async (): Promise<void> => {},
    isReady: (): boolean => true,
    execute: async (): Promise<readonly T[]> => {
      source.runs += 1;
      return rows();
    },
  };
  return source;
};

/** A source whose run is held open, so the `stale` window is observable. */
const deferredSource = (): QuerySource<Entity> & {
  runs: number;
  resolve: (rows: readonly Entity[]) => void;
} => {
  let release: ((rows: readonly Entity[]) => void) | null = null;
  const source = {
    runs: 0,
    ready: async (): Promise<void> => {},
    isReady: (): boolean => true,
    execute: (): Promise<readonly Entity[]> => {
      source.runs += 1;
      return new Promise<readonly Entity[]>((resolve) => {
        release = resolve;
      });
    },
    resolve: (rows: readonly Entity[]) => {
      const resolve = release;
      release = null;
      resolve?.(rows);
    },
  };
  return source;
};

describe("queryResultKey", () => {
  it("is canonical over object key order and distinct per surface", () => {
    const a: Query = {
      source: "todo",
      groups: [[{ kind: "field", field: "status", value: "open" }]],
      order: { field: "title", direction: "asc" },
      limit: 5,
      joins: [],
    };
    const b: Query = {
      joins: [],
      limit: 5,
      order: { direction: "asc", field: "title" },
      groups: [[{ value: "open", field: "status", kind: "field" }]],
      source: "todo",
    };
    expect(queryResultKey("rows", a)).toBe(queryResultKey("rows", b));
    expect(queryResultKey("rows", a)).not.toBe(queryResultKey("collection", a));
  });

  it("distinguishes an undefined predicate value from an absent one", () => {
    const withUndefined: Query = {
      ...emptyQuery("todo"),
      groups: [[{ kind: "field", field: "title", value: undefined }]],
    };
    const absent = {
      ...emptyQuery("todo"),
      groups: [[{ kind: "field", field: "title" }]],
    } as unknown as Query;
    expect(queryResultKey("rows", withUndefined)).not.toBe(queryResultKey("rows", absent));
  });
});

describe("query results: status and subscription", () => {
  it("starts unloaded, never as an empty result, then settles current", async () => {
    const replica = createReplica();
    const results = createQueryResults(replica);
    const source = sourceWith(() => [row("todo_1")]);
    const store = results.watch("rows", todoQuery(), source);

    expect(store.getSnapshot()).toEqual({
      data: undefined,
      status: "unloaded",
      loading: true,
      error: null,
    });

    const seen: string[] = [];
    store.subscribe(() => seen.push(store.getSnapshot().status));
    await flushTasks();

    expect(store.getSnapshot()).toMatchObject({ status: "current", loading: false });
    expect(store.getSnapshot().data).toEqual([row("todo_1")]);
    expect(seen).toEqual(["current"]);
  });

  it("notifies a listener that joins while the first run is in flight", async () => {
    const replica = createReplica();
    const results = createQueryResults(replica);
    let release: ((rows: readonly Entity[]) => void) | null = null;
    const finish = (rows: readonly Entity[]): void => {
      const resolve = release;
      release = null;
      resolve?.(rows);
    };
    let runs = 0;
    const source: QuerySource<Entity> = {
      ready: async () => {},
      isReady: () => true,
      execute: () => {
        runs += 1;
        if (runs === 1) {
          return new Promise<readonly Entity[]>((resolve) => {
            release = resolve;
          });
        }
        return [row("todo_1")];
      },
    };

    const store = results.watch("rows", todoQuery(), source);
    store.subscribe(() => {});
    await flushTasks();
    expect(runs).toBe(1);

    // A second listener joins before the change lands, while the first run
    // is still in flight; it still has to see the first result.
    const seen: string[] = [];
    store.subscribe(() => seen.push("late"), { initial: false });
    ingest(replica, "todo", "todo_1");
    finish([row("todo_1")]);
    await flushTasks();
    expect(seen).toContain("late");
  });

  it("notifies every listener that opted into the first run", async () => {
    const replica = createReplica();
    const results = createQueryResults(replica);
    const store = results.watch(
      "rows",
      todoQuery(),
      sourceWith(() => [row("todo_1")]),
    );
    const seen: string[] = [];
    store.subscribe(() => seen.push("first"));
    store.subscribe(() => seen.push("second"));
    await flushTasks();
    expect(seen.sort()).toEqual(["first", "second"]);
  });

  it("shares one entry and one run between identical queries", async () => {
    const replica = createReplica();
    const results = createQueryResults(replica);
    const source = sourceWith(() => [row("todo_1")]);

    const first = results.watch("rows", todoQuery(), source);
    first.subscribe(() => {});
    await flushTasks();

    const second = results.watch(
      "rows",
      todoQuery(),
      sourceWith(() => [row("todo_2")]),
    );
    expect(second.getSnapshot().data).toEqual([row("todo_1")]);
    expect(source.runs).toBe(1);
  });

  it("leaves an unsubscribed entry stale and re-runs it on remount", async () => {
    const replica = createReplica();
    ingest(replica, "todo", "todo_1");
    const results = createQueryResults(replica);
    let rows: readonly Entity[] = [row("todo_1")];
    const source = sourceWith(() => rows);
    const first = results.watch("rows", todoQuery(), source);
    const detach = first.subscribe(() => {});
    await flushTasks();
    expect(source.runs).toBe(1);
    detach();

    ingest(replica, "todo", "todo_2");
    rows = [row("todo_1"), row("todo_2")];
    expect(source.runs).toBe(1);
    expect(first.getSnapshot()).toMatchObject({ status: "stale", loading: false });
    expect(first.getSnapshot().data).toEqual([row("todo_1")]);

    const second = results.watch("rows", todoQuery(), source);
    expect(second.getSnapshot()).toMatchObject({ status: "stale", loading: false });
    const detachSecond = second.subscribe(() => {});
    await flushTasks();
    expect(second.getSnapshot().status).toBe("current");
    expect(second.getSnapshot().data).toEqual([row("todo_1"), row("todo_2")]);
    detachSecond();
  });
});

describe("query results: invalidation", () => {
  it("re-runs on a read-component hit, keeps data usable while stale, and notifies on the status change", async () => {
    const replica = createReplica();
    ingest(replica, "todo", "todo_1");
    const results = createQueryResults(replica);
    const source = deferredSource();
    const store = results.watch("rows", todoQuery(), source);
    let notified = 0;
    store.subscribe(() => {
      notified += 1;
    });
    await flushTasks();

    source.resolve([row("todo_1")]);
    await flushTasks();
    expect(store.getSnapshot().status).toBe("current");
    expect(notified).toBe(1);

    ingest(replica, "todo", "todo_2");
    expect(store.getSnapshot()).toMatchObject({ status: "stale", loading: false });
    expect(store.getSnapshot().data).toEqual([row("todo_1")]);
    expect(source.runs).toBe(2);
    // The pending async refresh publishes `stale` so a mounted view can show
    // the still-usable result while the new one is in flight.
    await flushTasks();
    expect(notified).toBe(2);

    source.resolve([row("todo_1"), row("todo_2")]);
    await flushTasks();
    expect(store.getSnapshot().status).toBe("current");
    expect(notified).toBe(3);
  });

  it("settles a published stale snapshot back to current when the async re-run is equal", async () => {
    const replica = createReplica();
    ingest(replica, "todo", "todo_1");
    const results = createQueryResults(replica);
    const source = deferredSource();
    const store = results.watch("rows", todoQuery(), source);
    let notified = 0;
    store.subscribe(() => {
      notified += 1;
    });
    await flushTasks();
    source.resolve([row("todo_1")]);
    await flushTasks();
    expect(notified).toBe(1);

    // The change re-runs to the same rows, but the pending refresh still
    // publishes `stale`; its settle must wake the view back to `current`.
    ingest(replica, "todo", "todo_1");
    await flushTasks();
    expect(store.getSnapshot()).toMatchObject({ status: "stale", loading: false });
    expect(notified).toBe(2);

    source.resolve([row("todo_1")]);
    await flushTasks();
    expect(store.getSnapshot().status).toBe("current");
    expect(store.getSnapshot().data).toEqual([row("todo_1")]);
    expect(notified).toBe(3);
  });

  it("stays stale through an unrelated batch while the re-run is in flight", async () => {
    const replica = createReplica();
    ingest(replica, "todo", "todo_1");
    const results = createQueryResults(replica);
    const source = deferredSource();
    const store = results.watch("rows", todoQuery(), source);
    store.subscribe(() => {});
    await flushTasks();
    source.resolve([row("todo_1")]);
    await flushTasks();
    expect(store.getSnapshot().status).toBe("current");

    // A relevant change starts a run that stays pending, so the visible result
    // still reflects the older revision.
    ingest(replica, "todo", "todo_1", "todo_1 next");
    expect(store.getSnapshot()).toMatchObject({ status: "stale", loading: false });
    expect(source.runs).toBe(2);

    // A peer write touches nothing this result reads; it must not claim the
    // pending run has caught up.
    ingest(replica, "note", "note_1");
    expect(store.getSnapshot()).toMatchObject({ status: "stale", loading: false });
    expect(source.runs).toBe(2);

    source.resolve([row("todo_1", "todo_1 next")]);
    await flushTasks();
    expect(store.getSnapshot()).toMatchObject({ status: "current", loading: false });
    expect(store.getSnapshot().data).toEqual([row("todo_1", "todo_1 next")]);
  });

  it("advances the revision and stays silent when no change touches its reads", async () => {
    const replica = createReplica();
    ingest(replica, "todo", "todo_1");
    const results = createQueryResults(replica);
    const source = sourceWith(() => [row("todo_1")]);
    const store = results.watch("rows", todoQuery(), source);
    let notified = 0;
    store.subscribe(() => {
      notified += 1;
    });
    await flushTasks();
    expect(source.runs).toBe(1);

    ingest(replica, "note", "note_1");
    expect(source.runs).toBe(1);
    expect(store.getSnapshot()).toMatchObject({ status: "current", loading: false });
    expect(notified).toBe(1);
  });

  it("re-runs on a relationship-row change when the query reads an edge", async () => {
    const replica = createReplica();
    ingest(replica, "todo", "todo_1");
    const results = createQueryResults(replica);
    const source = sourceWith(() => [row("todo_1")]);
    const query: Query = {
      ...emptyQuery("todo"),
      groups: [[{ kind: "relationship", as: "owner", type: "todo", anyOf: ["user_1"] }]],
    };
    const store = results.watch("rows", query, source);
    store.subscribe(() => {});
    await flushTasks();
    expect(source.runs).toBe(1);

    // An edge lands on its source row as the `ebb/link` component.
    writeLink(replica, "todo_1", "owner", "todo", "user_1");
    expect(source.runs).toBe(2);
  });

  it("does not notify when the re-run produces an equal result", async () => {
    const replica = createReplica();
    ingest(replica, "todo", "todo_1");
    const results = createQueryResults(replica);
    const source = sourceWith(() => [row("todo_1")]);
    const store = results.watch("rows", todoQuery(), source);
    let notified = 0;
    store.subscribe(() => {
      notified += 1;
    });
    await flushTasks();
    expect(notified).toBe(1);
    const beforeData = store.getSnapshot().data;

    ingest(replica, "todo", "todo_1", "todo_1");
    await flushTasks();
    expect(source.runs).toBe(2);
    expect(store.getSnapshot().data).toBe(beforeData);
    expect(store.getSnapshot().status).toBe("current");
    expect(notified).toBe(1);
  });
});

describe("query results: component-granular invalidation", () => {
  const statusQuery = (): Query => ({
    ...emptyQuery("todo"),
    groups: [[{ kind: "field", field: "status", value: "open" }]],
  });

  it("does not re-run a plan that reads another component", async () => {
    const replica = createReplica();
    write(replica, "todo_1", "todo", { status: "open", title: "Ship" });
    const results = createQueryResults(replica);
    const query = statusQuery();
    expect(planQuery(query).readComponents).toEqual(["todo/status"]);
    const source = sourceWith(() => ["todo_1"]);
    const store = results.watch("collection", query, source);
    store.subscribe(() => {});
    await flushTasks();
    expect(source.runs).toBe(1);

    // A collection result is the matching id set, so a title write is not a
    // component the plan read.
    write(replica, "todo_1", "todo", { title: "Ship it" });
    expect(source.runs).toBe(1);
    expect(store.getSnapshot()).toMatchObject({ status: "current", loading: false });

    write(replica, "todo_1", "todo", { status: "done" });
    expect(source.runs).toBe(2);
  });

  it("re-runs a full-scan collection only when the model's row set changes", async () => {
    const replica = createReplica();
    write(replica, "todo_1", "todo", { status: "open", title: "Ship" });
    const results = createQueryResults(replica);
    const query = emptyQuery("todo");
    // A scan with no predicate names no component: its id set depends on the
    // model's membership, not on any value it carries.
    expect(planQuery(query).readComponents).toEqual([]);
    const source = sourceWith(() => [row("todo_1")]);
    const store = results.watch("collection", query, source);
    store.subscribe(() => {});
    await flushTasks();
    expect(source.runs).toBe(1);

    write(replica, "todo_1", "todo", { title: "Ship it" });
    expect(source.runs).toBe(1);

    remove(replica, "todo_1");
    expect(source.runs).toBe(2);
  });

  it("reads the whole source model for a projected-row result", async () => {
    const replica = createReplica();
    write(replica, "todo_1", "todo", { status: "open", title: "Ship" });
    const results = createQueryResults(replica);
    const query = statusQuery();
    expect(selectionReadComponents(query)).toContain("todo/*");
    const source = sourceWith(() => [row("todo_1")]);
    const store = results.watch("rows", query, source);
    store.subscribe(() => {});
    await flushTasks();
    expect(source.runs).toBe(1);

    // The retained result carries the title, so a title write must re-run it.
    write(replica, "todo_1", "todo", { title: "Ship it" });
    expect(source.runs).toBe(2);
  });

  it("re-runs a plan when a row gains a component it excluded", async () => {
    const replica = createReplica();
    write(replica, "todo_1", "todo", { status: "open" });
    const results = createQueryResults(replica);
    const query: Query = {
      ...emptyQuery("todo"),
      groups: [
        [
          { kind: "field", field: "status", value: "open" },
          { kind: "existence", component: "todo/draft", present: false },
        ],
      ],
    };
    // `hasNot` reads the component even though it does not require it: the
    // component appearing is what removes the row from the result.
    expect(planQuery(query).readComponents).toEqual(["todo/status", "todo/draft"]);
    const source = sourceWith(() => ["todo_1"]);
    const store = results.watch("collection", query, source);
    store.subscribe(() => {});
    await flushTasks();
    expect(source.runs).toBe(1);

    write(replica, "todo_1", "todo", { draft: "wip" });
    expect(source.runs).toBe(2);
  });

  it("invalidates a component-scoped read on a membership change to its model", async () => {
    const replica = createReplica();
    write(replica, "todo_1", "todo", { status: "open" });
    const results = createQueryResults(replica);
    // A plan whose every branch names a component reads those components only;
    // a row entering or leaving the model's set still changes its result.
    const query: Query = {
      ...emptyQuery("todo"),
      groups: [[{ kind: "field", field: "status", value: "open" }]],
    };
    expect(planQuery(query).readComponents).toEqual(["todo/status"]);
    const source = sourceWith(() => ["todo_1"]);
    const store = results.watch("collection", query, source);
    store.subscribe(() => {});
    await flushTasks();
    expect(source.runs).toBe(1);

    // A delete names no component: a membership change reaches the read
    // through the model, and one of another model does not.
    write(replica, "note_1", "note", { status: "open" });
    expect(source.runs).toBe(1);

    const before = replica.revision;
    remove(replica, "todo_1");
    expect(replica.changesSince(before)).toMatchObject([
      { kind: "membership", membership: "left", models: ["todo"] },
    ]);
    expect(source.runs).toBe(2);
  });

  it("re-runs a membership-only plan when membership changes", async () => {
    const replica = createReplica();
    write(replica, "todo_1", "todo", { status: "open" });
    const results = createQueryResults(replica);
    const query: Query = {
      ...emptyQuery("todo"),
      groups: [[{ kind: "membership", anyOf: ["group_1"] }]],
    };
    // A membership predicate reads the group's `scope` index rather than a
    // component: `structuralReads` declares it, and the plan names none.
    expect(planQuery(query).readComponents).toEqual([]);
    expect(structuralReads(query).indices).toEqual([{ index: "scope", key: "group_1" }]);
    const source = sourceWith(() => ["todo_1"]);
    const store = results.watch("collection", query, source);
    store.subscribe(() => {});
    await flushTasks();
    expect(source.runs).toBe(1);

    write(replica, "eg_1", "membership", { entity_id: "todo_1", group_id: "group_1" });
    expect(source.runs).toBe(2);
  });

  it("does not re-run a component-scoped read on another platform component's write", async () => {
    const replica = createReplica();
    write(replica, "g_1", "group", { name: "Team" });
    // The grant row exists before the read: the write below is then a content
    // change, not a row entering the platform model's set.
    write(replica, "gm_1", "grant", { actor_id: "a", group_id: "g_1", permissions: [] });
    const results = createQueryResults(replica);
    // A value view reads one component of the shared `ebb` model, not the model.
    const query: Query = {
      ...emptyQuery("ebb", ["ebb/group"]),
      groups: [[{ kind: "field", field: "name", value: "Team" }]],
    };
    const source = sourceWith(() => ["g_1"]);
    const store = results.watch("collection", query, source);
    store.subscribe(() => {});
    await flushTasks();
    expect(source.runs).toBe(1);

    write(replica, "gm_1", "grant", { actor_id: "a", group_id: "g_1", permissions: ["ebb.read"] });
    await flushTasks();
    expect(source.runs).toBe(1);

    write(replica, "g_1", "group", { name: "Renamed" });
    expect(source.runs).toBe(2);
  });

  it("invalidates a whole-model read on a change that names no component", async () => {
    const replica = createReplica();
    write(replica, "todo_1", "todo", { status: "open" });
    const results = createQueryResults(replica);
    const source = sourceWith(() => [row("todo_1")]);
    const store = results.watch("rows", emptyQuery("todo"), source);
    store.subscribe(() => {});
    await flushTasks();
    expect(source.runs).toBe(1);

    // Detaching the last component leaves a row that exists with nothing
    // attached; tombstoning it names no component, so only a whole-model read
    // can see it leave.
    detach(replica, "todo_1", "todo", "status");
    const before = replica.revision;
    remove(replica, "todo_1");
    expect(replica.changesSince(before)).toMatchObject([
      { kind: "membership", membership: "left", models: ["todo"] },
    ]);
    await flushTasks();
    expect(source.runs).toBe(3);
  });

  it("does not re-run a model read when an ebb/* overlay lands on its row", async () => {
    const replica = createReplica();
    write(replica, "todo_1", "todo", { status: "open", title: "Ship" });
    const results = createQueryResults(replica);
    // An `ebb/*` component may sit on a row of any model and never determines
    // the row's model (the prefix is the model namespace), so a `todo/*` read's components
    // are untouched by an edge write.
    const source = sourceWith(() => [row("todo_1")]);
    const store = results.watch("rows", emptyQuery("todo"), source);
    store.subscribe(() => {});
    await flushTasks();
    expect(source.runs).toBe(1);

    write(replica, "todo_1", "ebb", { link: "x" });
    expect(source.runs).toBe(1);
  });

  it("re-runs a rows read for a row that enters the model", async () => {
    // A create plus a component write is a row entering the set a rows read
    // scans, so the result re-runs.
    const replica = createReplica();
    const results = createQueryResults(replica);
    const source = sourceWith(() => replica.iterate("document"));
    const store = results.watch("rows", emptyQuery("document"), source);
    store.subscribe(() => {});
    await flushTasks();
    expect(source.runs).toBe(1);

    gsn += 1;
    replica.ingest(
      { id: `a_${gsn}`, actor_id: "a", hlc: makeHlc(gsn), gsn, updates: [] },
      [
        {
          id: `u_${gsn}_create`,
          subject_id: "doc_1",
          model: "document",
          method: "create",
          hlc: makeHlc(gsn),
          data: null,
        },
        {
          id: `u_${gsn}_text`,
          subject_id: "doc_1",
          component: componentName("document", "text"),
          method: "replace",
          data: { value: "body", update_id: `u_${gsn}`, hlc: makeHlc(gsn) },
        },
      ],
      gsn,
    );

    await flushTasks();
    expect(source.runs).toBe(2);
    expect(store.getSnapshot()).toMatchObject({ status: "current" });
    expect((store.getSnapshot().data ?? []).map((row) => row.id)).toEqual(["doc_1"]);
  });
});

describe("query results: failure", () => {
  it("surfaces a failed run and clears it on the next success", async () => {
    const replica = createReplica();
    ingest(replica, "todo", "todo_1");
    const results = createQueryResults(replica);
    let shouldFail = true;
    const source: QuerySource<Entity> = {
      ready: async () => {},
      isReady: () => true,
      execute: async () => {
        if (shouldFail) throw new Error("boom");
        return [row("todo_1")];
      },
    };
    const store = results.watch("rows", todoQuery(), source);
    let notified = 0;
    store.subscribe(() => {
      notified += 1;
    });
    await flushTasks();

    expect(store.getSnapshot()).toMatchObject({ status: "failed", loading: false });
    expect(store.getSnapshot().error?.message).toBe("boom");
    expect(notified).toBe(1);

    shouldFail = false;
    ingest(replica, "todo", "todo_2");
    await flushTasks();
    expect(store.getSnapshot()).toMatchObject({ status: "current", error: null });
    expect(store.getSnapshot().data).toEqual([row("todo_1")]);
    expect(notified).toBe(2);
  });
});

describe("query results: one inactive lifetime (#941)", () => {
  const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

  /**
   * A replica that does not hold the row yet, so a store read is observable.
   * The result claims that component while it is live *and* while it is the
   * inactive result that owns it.
   */
  const readBackReplica = (residencyTtlMs?: number) => {
    const rows: Record<string, Entity> = { todo_1: row("todo_1") };
    let reads = 0;
    const replica = createReplica({
      readComponent: async (id) => {
        reads += 1;
        return rows[id] ?? null;
      },
      residencyTtlMs,
    });
    return { replica, reads: () => reads };
  };

  /**
   * A source that reads the row's component through the replica, as a page read
   * does. `runs` tallies every run across the sources one entry sees: a remount
   * reuses the entry's original source, so the remount's own object never runs.
   */
  const readingSource = (
    replica: ReturnType<typeof createReplica>,
    counter: { runs: number },
  ): QuerySource<Entity> => ({
    ready: async (): Promise<void> => {},
    isReady: (): boolean => true,
    execute: async (): Promise<readonly Entity[]> => {
      counter.runs += 1;
      await replica.read("todo_1", ["todo/title"]);
      const entity = replica.get("todo_1");
      return entity === undefined ? [] : [entity];
    },
  });

  const resultsOver = (
    replica: ReturnType<typeof createReplica>,
    residencyTtlMs: number,
  ): { results: ReturnType<typeof createQueryResults>; registry: SubscriptionRegistry } => {
    const registry = createSubscriptionRegistry(replica, { residencyTtlMs });
    return { results: createQueryResults(replica, registry), registry };
  };

  it("reuses a warm result on remount with no store read and no re-run", async () => {
    const { replica, reads } = readBackReplica();
    const { results } = resultsOver(replica, 100);
    const counter = { runs: 0 };
    const first = results.watch("rows", todoQuery(), readingSource(replica, counter));
    const detach = first.subscribe(() => {});
    await waitFor(() => first.getSnapshot().status === "current");
    expect(counter.runs).toBe(1);
    expect(reads()).toBe(1);
    detach();

    // A change to another model is not a change to what the result read.
    write(replica, "note_1", "note", { title: "Peer" });

    const remount = results.watch("rows", todoQuery(), readingSource(replica, counter));
    expect(remount.getSnapshot()).toMatchObject({ status: "current", loading: false });
    expect(remount.getSnapshot().data).toHaveLength(1);
    const off = remount.subscribe(() => {});
    await flushTasks();
    expect(counter.runs).toBe(1);
    expect(reads()).toBe(1);
    off();
  });

  it("keeps an inactive result stale across a batch it does not read", async () => {
    const { replica } = readBackReplica();
    const { results, registry } = resultsOver(replica, 100);
    const counter = { runs: 0 };
    const source = readingSource(replica, counter);
    const store = results.watch("rows", todoQuery(), source);
    const detach = store.subscribe(() => {});
    await waitFor(() => store.getSnapshot().status === "current");
    detach();
    const settled = replica.revision;

    // A relevant change marks the inactive result stale without running it: the
    // entry holds its revision back so the status stays honest.
    ingest(replica, "todo", "todo_2");
    expect(store.getSnapshot()).toMatchObject({ status: "stale", loading: false });
    expect(counter.runs).toBe(1);
    expect(registry.peek("query", queryResultKey("rows", todoQuery()))?.revision).toBe(settled);

    // A change to another model reaches nothing this result reads, and must not
    // let the inactive result look current again.
    write(replica, "note_1", "note", { title: "Peer" });
    expect(store.getSnapshot()).toMatchObject({ status: "stale", loading: false });
    expect(counter.runs).toBe(1);
    expect(registry.peek("query", queryResultKey("rows", todoQuery()))?.revision).toBe(settled);
  });

  it("re-runs once on remount when a relevant change landed while inactive", async () => {
    const { replica, reads } = readBackReplica();
    const { results } = resultsOver(replica, 100);
    const counter = { runs: 0 };
    const source = readingSource(replica, counter);
    const first = results.watch("rows", todoQuery(), source);
    const detach = first.subscribe(() => {});
    await waitFor(() => first.getSnapshot().status === "current");
    detach();

    write(replica, "todo_1", "todo", { title: "Renamed" });
    // The inactive result is marked stale without re-running: nobody is listening.
    expect(counter.runs).toBe(1);
    expect(results.watch("rows", todoQuery(), source).getSnapshot()).toMatchObject({
      status: "stale",
      loading: false,
    });

    const remount = results.watch("rows", todoQuery(), readingSource(replica, counter));
    remount.subscribe(() => {});
    await waitFor(() => remount.getSnapshot().status === "current");
    expect(counter.runs).toBe(2);
    expect(reads()).toBe(1);
    expect(remount.getSnapshot().data?.[0]?.data.fields.title?.value).toBe("Renamed");
  });

  it("keeps a result while it still has a subscriber, past the TTL", async () => {
    const { replica } = readBackReplica();
    const { results } = resultsOver(replica, 10);
    const counter = { runs: 0 };
    const store = results.watch("rows", todoQuery(), readingSource(replica, counter));
    const off = store.subscribe(() => {});
    await waitFor(() => store.getSnapshot().status === "current");

    // Only an inactive result has a lifetime; a live one is never ended by the
    // clock, so its claims and its result stay as long as the subscriber does.
    await sleep(30);
    const remount = results.watch("rows", todoQuery(), readingSource(replica, counter));
    expect(remount.getSnapshot()).toMatchObject({ status: "current", loading: false });
    expect(counter.runs).toBe(1);
    off();
  });

  it("drops the result after the residency TTL and releases the claims it owned", async () => {
    const { replica, reads } = readBackReplica(20);
    const { results, registry } = resultsOver(replica, 20);
    const counter = { runs: 0 };
    const store = results.watch("rows", todoQuery(), readingSource(replica, counter));
    const detach = store.subscribe(() => {});
    await waitFor(() => store.getSnapshot().status === "current");
    detach();
    expect(replica.stats().residency).toMatchObject({ held: 1, inGrace: 0 });

    // The result's lifetime is the same one a released value gets: when it
    // ends, its hold goes. The value is a leaf, so it stays in the row entry
    // and no residency key or grace timer remains.
    await waitFor(() => registry.peek("query", queryResultKey("rows", todoQuery())) === undefined);
    expect(replica.stats().residency).toMatchObject({ held: 0, inGrace: 0, resident: 0 });
    await sleep(40);
    expect(replica.stats().residency.resident).toBe(0);

    const remount = results.watch("rows", todoQuery(), readingSource(replica, counter));
    expect(remount.getSnapshot()).toMatchObject({ data: undefined, status: "unloaded" });
    remount.subscribe(() => {});
    await waitFor(() => remount.getSnapshot().status === "current");
    expect(counter.runs).toBe(2);
    // The value is a leaf and stays in the row index, so the re-run projects
    // it without going back to the store.
    expect(reads()).toBe(1);
  });

  it("owns no timer: unsubscribing arms the one retention timer", async () => {
    const { replica } = readBackReplica();
    const { results } = resultsOver(replica, 40);
    const store = results.watch("rows", todoQuery(), readingSource(replica, { runs: 0 }));
    const detach = store.subscribe(() => {});
    await waitFor(() => store.getSnapshot().status === "current");

    const armed = vi.spyOn(globalThis, "setTimeout");
    armed.mockClear();
    detach();
    try {
      expect(armed.mock.calls.filter(([, delay]) => delay === 40)).toHaveLength(1);
      // The result still owns its claim, so the hold table arms nothing.
      expect(replica.stats().residency.timers).toBe(0);
    } finally {
      armed.mockRestore();
    }
  });

  /**
   * An inactive entry still carries the claim set of the result it published,
   * not the set a fresh read would produce. A component the replica dropped
   * while nobody was listening stays listed until the result re-runs, which is
   * one dispatch and at most one extra run on remount — healing it on dispatch
   * instead would be a re-run for a result nobody is reading.
   */
  it("keeps a dropped component claimed until the result re-runs, then heals", async () => {
    const replica = createReplica({
      readComponent: async () => null,
      residencyTtlMs: 100,
    });
    ingest(replica, "todo", "todo_1");
    write(replica, "todo_1", "todo", { notes: "paged out" });
    const { results, registry } = resultsOver(replica, 100);
    const key = queryResultKey("rows", todoQuery());
    const source = sourceWith(() => {
      const entity = replica.get("todo_1");
      return entity === undefined ? [] : [entity];
    });

    const store = results.watch("rows", todoQuery(), source);
    const off = store.subscribe(() => {});
    await waitFor(() => store.getSnapshot().status === "current");
    off();

    const claimed = (): readonly string[] =>
      (registry.peek("query", key)?.dependencies ?? [])
        .flatMap((dependency) => dependency.components)
        .sort();
    expect(claimed()).toEqual(["todo/notes", "todo/title"]);

    // Dropped while the result is inactive: the result still reflects the
    // value it read, so the entry keeps claiming it until that result re-runs.
    detach(replica, "todo_1", "todo", "notes");
    expect(registry.peek("query", key)?.state).toBe("inactive");
    expect(claimed()).toEqual(["todo/notes", "todo/title"]);

    const remount = results.watch("rows", todoQuery(), source);
    const offRemount = remount.subscribe(() => {});
    await waitFor(() => remount.getSnapshot().status === "current");
    await flushTasks();

    // One re-run on remount, not one per stale claim, and the claim set now
    // describes the result the new run published.
    expect(source.runs).toBe(2);
    expect(claimed()).toEqual(["todo/title"]);
    offRemount();
  });
});

describe("query results: change-journal floor (#499)", () => {
  it("forces a full re-run when a slow run lets the change journal trim past its start", async () => {
    const replica = createReplica({ journalCapacity: 2 });
    ingest(replica, "todo", "todo_1");
    const results = createQueryResults(replica);
    const source = deferredSource();
    const store = results.watch("rows", todoQuery(), source);
    store.subscribe(() => {});
    await flushTasks();

    // Prime the results at revision 1.
    source.resolve([row("todo_1")]);
    await flushTasks();
    expect(store.getSnapshot().status).toBe("current");
    expect(replica.changeFloor).toBe(0);

    // A relevant change starts the second run at revision 2 and holds it open.
    ingest(replica, "todo", "todo_1", "todo_1 next");
    expect(source.runs).toBe(2);

    // More changes than the journal retains land while that run is pending.
    for (let i = 0; i < 5; i += 1) ingest(replica, "note", `note_${i}`);
    expect(replica.changeFloor).toBeGreaterThan(2);

    // The run settles at revision 2, which is now below the floor. Without the
    // floor the note-only change journal would not intersect the reads; the gap
    // forces the full re-run instead.
    source.resolve([row("todo_1", "todo_1 next")]);
    await flushTasks();
    expect(source.runs).toBe(3);

    source.resolve([row("todo_1", "todo_1 next")]);
    await flushTasks();
    expect(store.getSnapshot().status).toBe("current");
    expect(store.getSnapshot().data).toEqual([row("todo_1", "todo_1 next")]);
  });
});

describe("query results: hold ownership (#937)", () => {
  /** A replica that does not hold the row, so a claim is observable. */
  const readBackReplica = (): ReturnType<typeof createReplica> => {
    const rows: Record<string, Entity> = { todo_1: row("todo_1") };
    return createReplica({
      readComponent: async (id) => rows[id] ?? null,
      residencyTtlMs: 20,
    });
  };

  const resultsOver = (replica: ReturnType<typeof createReplica>) =>
    createQueryResults(replica, createSubscriptionRegistry(replica, { residencyTtlMs: 20 }));

  it("holds the components a live result read and keeps them through its inactive lifetime", async () => {
    const replica = readBackReplica();
    await replica.read("todo_1", ["todo/title"]);
    const results = resultsOver(replica);
    const store = results.watch(
      "rows",
      todoQuery(),
      sourceWith(() => [row("todo_1")]),
    );
    const detach = store.subscribe(() => {});
    await flushTasks();

    // A projected-row result reads its source model whole, so the live entry
    // keeps the row's component resident.
    expect(replica.stats().residency).toMatchObject({
      held: 1,
      inGrace: 0,
      byComponent: { "todo/title": { held: 1, inGrace: 0 } },
    });

    // The inactive result is the only owner left, so the value stays held for
    // the one residency TTL and is released when the result ends.
    detach();
    expect(replica.stats().residency).toMatchObject({ held: 1, inGrace: 0 });
    await waitFor(() => replica.stats().residency.held === 0);
    // The component is a leaf, so the release leaves no residency key behind.
    expect(replica.stats().residency).toMatchObject({ held: 0, inGrace: 0, resident: 0 });
  });

  it("keeps its claims through a failed run and releases them when the result ends", async () => {
    const replica = readBackReplica();
    await replica.read("todo_1", ["todo/title"]);
    const results = resultsOver(replica);
    let shouldFail = false;
    const source: QuerySource<Entity> = {
      ready: async () => {},
      isReady: () => true,
      execute: () => {
        if (shouldFail) throw new Error("boom");
        return [row("todo_1")];
      },
    };
    const store = results.watch("rows", todoQuery(), source);
    const detach = store.subscribe(() => {});
    await flushTasks();
    expect(replica.stats().residency.held).toBe(1);

    shouldFail = true;
    ingest(replica, "todo", "todo_1");
    await flushTasks();
    expect(store.getSnapshot()).toMatchObject({ status: "failed" });
    // A retry is coming, so a failed entry keeps what it read.
    expect(replica.stats().residency.held).toBe(1);

    detach();
    await waitFor(() => replica.stats().residency.held === 0);
  });

  it("keeps its claims through a render throw and releases them when the result ends", async () => {
    const replica = readBackReplica();
    await replica.read("todo_1", ["todo/title"]);
    const results = resultsOver(replica);
    const store = results.watch("rows", todoQuery(), {
      ready: async () => {},
      isReady: () => true,
      execute: () => [row("todo_1")],
    });

    // A synchronous source settles inside `subscribe`, so the render throw
    // escapes with the store still holding a claim and no unsubscribe handle.
    expect(() =>
      store.subscribe(() => {
        throw new Error("render");
      }),
    ).toThrow("render");

    // The result is retained for the same lifetime as any other; the claim goes
    // when the result ends rather than being handed to a subscriber that never
    // existed.
    await flushTasks();
    expect(replica.stats().residency).toMatchObject({ held: 1, inGrace: 0 });
    await waitFor(() => replica.stats().residency.held === 0);
    // The released leaf never enters grace, so no expiry timer is armed.
    expect(replica.stats().residency.timers).toBe(0);
  });
});
