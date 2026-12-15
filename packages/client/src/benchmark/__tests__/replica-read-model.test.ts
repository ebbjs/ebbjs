/**
 * Structural invariants of the replica read-model benchmark (#503).
 *
 * The benchmark itself measures wall-clock and heap, which no test should
 * assert on. What it must never do is measure the wrong thing: a fixture whose
 * degrees are not what its report claims, a body that is silently resident, or
 * a traversal that reaches the store instead of the replica's index. Those are
 * shape properties, so they are asserted here at a few hundred rows.
 */

import { describe, expect, it, vi } from "vitest";
import { Type } from "@sinclair/typebox";
import { componentName, isFieldMap, linkEdges, makeHlc, systemValue } from "@ebbjs/core";
import type { Action, Entity } from "@ebbjs/core";
import { createReplica } from "@ebbjs/storage/replica";

import { emptyQuery } from "../../sync/query";
import {
  type AdjacencyReader,
  forwardMany,
  forwardOne,
  membershipGroups,
  reverse,
} from "../../sync/relationship";
import { seedReplicaRow } from "../../sync/test-utils";
import {
  createCounterSet,
  createCountingStore,
  createIndexCounter,
  measureInactiveResult,
  replicaAdjacency,
  replicaRowReader,
} from "../harness";
import {
  configWith,
  createResidentEntries,
  createWorkspace,
  BODY_TYPE,
  pageId,
  parentIndexOf,
  referenceTargetIndex,
  spreadIndices,
  summariseIndexKeys,
  type RowEntry,
} from "../workspace";

const N = 300;
const BRANCH = 10;
const REFS_PER_PAGE = 2;

const pageShape = Type.Object({ title: Type.String() });
const groupShape = Type.Object({ name: Type.String() });

const setup = (n: number) => {
  const config = configWith({
    n,
    branch: BRANCH,
    refsPerPage: REFS_PER_PAGE,
    bodyBlocks: 3,
    bodyChars: 40,
  });
  const workspace = createWorkspace(config);
  const store = createCountingStore(workspace.rows);
  const replica = createReplica({
    readComponent: store.read,
    // Disabled so a read stays warm across the assertions below.
    residencyTtlMs: 0,
  });
  replica.load(workspace.record);
  const index = createIndexCounter();
  const adjacency: AdjacencyReader = index.adjacency(replicaAdjacency(replica));
  return {
    workspace,
    store,
    replica,
    adjacency,
    reader: replicaRowReader(replica),
    counters: createCounterSet(store, index),
  };
};

const append = (map: Map<string, string[]>, key: string, value: string): void => {
  const values = map.get(key);
  if (values === undefined) map.set(key, [value]);
  else values.push(value);
};

const distinct = (values: readonly string[] | undefined): readonly string[] =>
  [...new Set(values ?? [])].sort();

/**
 * Expected adjacency read straight off the fixture rows — a naive recount that
 * shares no code with the replica's index derivation, so a generator change
 * that breaks the documented shape fails here.
 */
interface Tally {
  readonly children: ReadonlyMap<string, readonly string[]>;
  readonly parent: ReadonlyMap<string, string>;
  readonly references: ReadonlyMap<string, readonly string[]>;
  readonly backlinks: ReadonlyMap<string, readonly string[]>;
  readonly groups: ReadonlyMap<string, readonly string[]>;
}

const tallyWorkspace = (rows: readonly Entity[]): Tally => {
  const children = new Map<string, string[]>();
  const parent = new Map<string, string>();
  const references = new Map<string, string[]>();
  const backlinks = new Map<string, string[]>();
  const groups = new Map<string, string[]>();

  for (const entity of rows) {
    // A link is a key of its source row, so the edges a page carries are read
    // off the page itself.
    for (const edge of linkEdges(entity)) {
      if (edge.as === "parent") {
        parent.set(entity.id, edge.targetId);
        append(children, edge.targetId, entity.id);
      } else if (edge.as === "references") {
        append(references, entity.id, edge.targetId);
        append(backlinks, edge.targetId, entity.id);
      }
    }
    // The store's rows are whole, so the tally reads membership off the row
    // rather than off the record's entry: the recount shares no code with the
    // fixture's entry builder.
    const membership = systemValue(entity, "membership");
    const member = membership?.["entity_id"];
    const group = membership?.["group_id"];
    if (typeof member === "string" && typeof group === "string") {
      append(groups, member, group);
    }
  }

  return { children, parent, references, backlinks, groups };
};

const idsOf = (rows: readonly { readonly id: string }[]): readonly string[] =>
  rows.map((row) => row.id).sort();

describe("replica read-model workspace", () => {
  it("builds the resident entries the workspace record holds", () => {
    const { workspace } = setup(N);
    const resident = createResidentEntries(workspace.config);
    const metadata = workspace.record.entries.filter((entry) => entry.model !== BODY_TYPE);

    expect(resident.length).toBe(workspace.counts.residentRows);
    expect(resident.length).toBe(metadata.length);
    expect(idsOf(resident)).toEqual(idsOf(metadata));
    expect(new Set(resident.map((entry) => entry.id)).size).toBe(resident.length);
    expect(resident.filter((entry) => entry.model === BODY_TYPE)).toEqual([]);
  });

  // The record builder in `workspace.ts` mirrors the storage package's
  // `entryOf`, which is not exported. Applying the same rows through `ingest`
  // and reading `toRecord()` is the shipped answer, so this pins the fixture to
  // it: a shape rule the fixture applies wrongly fails here rather than quietly
  // measuring a record no client would write.
  it("builds the entries that applying the same rows produces", () => {
    const { workspace } = setup(N);
    const applied = createReplica();
    for (const row of workspace.rows.values()) seedReplicaRow(applied, row);
    const byId = new Map(applied.toRecord().entries.map((entry) => [entry.id, entry]));

    const derived = (entry: RowEntry | undefined) =>
      entry === undefined
        ? null
        : {
            id: entry.id,
            model: entry.model,
            exists: entry.exists,
            deleted: entry.deleted,
            components: [...entry.components],
            versions: entry.versions,
            fields: entry.fields,
            edges: [...entry.edges],
            membership: entry.membership,
          };

    for (const entry of workspace.record.entries) {
      expect(derived(entry)).toEqual(derived(byId.get(entry.id)));
    }
  });

  it("loads the row list, with no body value resident", () => {
    const { replica, workspace } = setup(N);
    const stats = replica.stats();

    // The membership and group rows are the platform rows; a page's edges are
    // keys of the page row, so they add none. Every row of the record is in the
    // list, the body rows included (#977).
    expect(stats.byModel).toEqual({
      page: N,
      ebb: N + 1,
      [BODY_TYPE]: workspace.counts.bodyRows,
    });
    expect(stats.entities).toBe(workspace.counts.recordRows);

    // One reverse entry per live edge plus one per membership row; only a
    // membership keeps a forward entry, because a source's own edges are a
    // component read of its row. The `group` row indexes nothing.
    const indexShape = summariseIndexKeys(workspace.record.entries);
    const edges = N - 1 + N * REFS_PER_PAGE;
    const indexable = edges + N;
    expect(indexShape.reverseRows).toBe(indexable);
    expect(indexShape.forwardRows).toBe(N);
    expect(indexShape.reverseKeys).toBeGreaterThan(0);
    expect(indexShape.reverseKeys).toBeLessThanOrEqual(indexable);
  });

  it("seeds the documented degrees", async () => {
    const { workspace, adjacency, reader } = setup(N);
    // Read off the store's whole rows, not the record's entries: a recount that
    // shares no code with the fixture's entry builder.
    const tally = tallyWorkspace([...workspace.rows.values()]);

    // Closed form, independent of the row recount: the root has BRANCH
    // children unless the tree is smaller than a branch.
    expect(tally.children.get(pageId(0))).toHaveLength(Math.min(BRANCH, N - 1));

    for (const index of spreadIndices(N, 12)) {
      const id = pageId(index);

      const children = await reverse(reader, adjacency, id, "page", pageShape, "parent", "page");
      expect(idsOf(children)).toEqual(distinct(tally.children.get(id)));

      const parent = await forwardOne(reader, adjacency, id, "page", "parent", "page");
      expect(parent?.id ?? null).toBe(tally.parent.get(id) ?? null);
      expect(parent?.id ?? null).toBe(index === 0 ? null : pageId(parentIndexOf(index, BRANCH)));

      const references = await forwardMany(
        reader,
        adjacency,
        id,
        "page",
        "page",
        pageShape,
        "references",
        "page",
      );
      expect(idsOf(references)).toEqual(distinct(tally.references.get(id)));
      expect(distinct(tally.references.get(id))).toEqual(
        [
          ...new Set(
            Array.from({ length: REFS_PER_PAGE }, (_, ref) => referenceTargetIndex(index, ref, N)),
          ),
        ]
          .sort((a, b) => a - b)
          .map(pageId),
      );

      const backlinks = await reverse(
        reader,
        adjacency,
        id,
        "page",
        pageShape,
        "references",
        "page",
      );
      expect(idsOf(backlinks)).toEqual(distinct(tally.backlinks.get(id)));

      const groups = await membershipGroups(reader, adjacency, id, "ebb", groupShape);
      expect(idsOf(groups)).toEqual(distinct(tally.groups.get(id)));
    }
  });

  it("measures a released result's held rows and bytes (#966)", () => {
    const { replica, workspace } = setup(N);

    const measured = measureInactiveResult(replica, emptyQuery("page"), () =>
      replica.iterate("page"),
    );

    expect(measured.entries).toBe(1);
    expect(measured.rows).toBe(N);
    expect(measured.bytes).toBeGreaterThan(0);
    // The released entry does not outlive the measurement: closing the registry
    // ends it, so a later read finds nothing.
    expect(replica.stats().entities).toBe(workspace.counts.recordRows);
  });

  it("splits its retained bytes into row envelopes, values, and index (#966)", () => {
    const { replica, workspace } = setup(N);
    const bytes = replica.bytes();

    expect(bytes.rows).toBeGreaterThan(0);
    expect(bytes.values).toBeGreaterThan(0);
    expect(bytes.index).toBeGreaterThan(0);
    expect(bytes.journal).toBe(0);
    expect(bytes.unconfirmedWrites).toBe(0);
    expect(bytes.total).toBe(bytes.rows + bytes.values + bytes.index);

    // The two base categories partition a loaded entry: `rows` is the envelope
    // and `values` the entry's `fields`. A loaded record holds no value cache,
    // so the two together are exactly what the row list carries; the entry's
    // components, versions, edges and membership are index instead.
    const envelopeJson = (entry: RowEntry): number =>
      Buffer.byteLength(
        JSON.stringify({
          id: entry.id,
          model: entry.model,
          exists: entry.exists,
          created_hlc: entry.createdHlc,
          updated_hlc: entry.updatedHlc,
          deleted_hlc: entry.deletedHlc,
          last_gsn: entry.lastGsn,
        }),
        "utf8",
      );
    const expectedRows = workspace.record.entries.reduce(
      (sum, entry) => sum + envelopeJson(entry),
      0,
    );
    const expectedValues = workspace.record.entries.reduce(
      (sum, entry) => sum + Buffer.byteLength(JSON.stringify(entry.fields), "utf8"),
      0,
    );
    expect(bytes.rows).toBe(expectedRows);
    expect(bytes.values).toBe(expectedValues);
  });

  // #977: a body row is in the record's row list, and its value is not. The
  // value comes from the store, one cold read, then none while warm.
  it("keeps body values off the loaded set: one store read cold, none while warm", async () => {
    const { workspace, store, replica } = setup(N);
    const stats = replica.stats();
    expect(stats.byModel[BODY_TYPE]).toBe(workspace.counts.bodyRows);

    const body = workspace.bodyIds[0];
    if (body === undefined) throw new Error("fixture produced no body id");
    // The row exists and carries the component; the value does not.
    expect(replica.get(body)?.id).toBe(body);
    expect(replica.isComponentResident(body, `${BODY_TYPE}/content`)).toBe(false);

    store.reset();
    const loaded = await replica.read(body, [`${BODY_TYPE}/content`]);
    expect(loaded?.id).toBe(body);
    expect(store.snapshot()).toEqual({ calls: 1, rows: 1 });
    const content = loaded?.data.fields["content"];
    expect(content !== undefined && isFieldMap(content) ? Object.keys(content.map).length : 0).toBe(
      3,
    );

    // The read released its claim before returning, so the body is resident on
    // the grace period alone, and a warm re-read reads nothing.
    store.reset();
    await replica.read(body, [`${BODY_TYPE}/content`]);
    expect(store.snapshot().calls).toBe(0);
    expect(replica.stats().residency).toMatchObject({
      held: 0,
      inGrace: 1,
      resident: 1,
      byComponent: { "page_content/content": { held: 0, inGrace: 1 } },
    });
  });

  // #972/#957: a map-shaped body applied by the log follows holds and grace,
  // so with no hold it enters grace directly and drops once the grace ends.
  it("drops a log-applied map body after its grace period, leaving the row and revision", async () => {
    vi.useFakeTimers();
    try {
      const { workspace } = setup(N);
      const body = workspace.rows.get(workspace.bodyIds[0] ?? "");
      if (body === undefined) throw new Error("fixture produced no body row");
      const content = body.data.fields.content;
      if (content === undefined) throw new Error("fixture produced a body with no content");

      // Synced through the log, not `load`ed: `load` adopts a record whole and
      // never installs a removable value, so it could not exercise this path.
      const applied = createReplica({ residencyTtlMs: 1_000 });
      const action: Action = {
        id: "a_body",
        actor_id: "bench",
        hlc: makeHlc(1),
        gsn: 1,
        updates: [
          {
            id: "u_body_create",
            subject_id: body.id,
            model: BODY_TYPE,
            method: "create",
            hlc: makeHlc(1),
            data: null,
          },
          {
            id: "u_body_content",
            subject_id: body.id,
            component: componentName(BODY_TYPE, "content"),
            method: "merge",
            data: content,
          },
        ],
      };
      applied.ingest(action, action.updates, 1);
      const revision = applied.revision;

      expect(applied.get(body.id)?.data.fields.content).toEqual(content);
      expect(applied.stats().byModel[BODY_TYPE]).toBe(1);
      expect(applied.stats().residency).toMatchObject({
        held: 0,
        inGrace: 1,
        resident: 1,
        timers: 1,
        byComponent: { "page_content/content": { held: 0, inGrace: 1 } },
      });

      await vi.advanceTimersByTimeAsync(1_000);

      // The value left memory; the row, its carried component, the index and
      // the revision did not move.
      expect(applied.get(body.id)?.data.fields.content).toBeUndefined();
      expect(applied.isComponentResident(body.id, componentName(BODY_TYPE, "content"))).toBe(false);
      expect(applied.stats().byModel[BODY_TYPE]).toBe(1);
      expect(applied.components(componentName(BODY_TYPE, "content"))).toEqual([body.id]);
      expect(applied.revision).toBe(revision);
      expect(applied.stats().residency).toMatchObject({
        held: 0,
        inGrace: 0,
        resident: 0,
        timers: 0,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads traversals off the replica index, never the store", async () => {
    const { adjacency, reader, counters } = setup(N);

    const reads = [
      (id: string) => reverse(reader, adjacency, id, "page", pageShape, "parent", "page"),
      (id: string) => forwardOne(reader, adjacency, id, "page", "parent", "page"),
      (id: string) =>
        forwardMany(reader, adjacency, id, "page", "page", pageShape, "references", "page"),
      (id: string) => reverse(reader, adjacency, id, "page", pageShape, "references", "page"),
      (id: string) => membershipGroups(reader, adjacency, id, "group", groupShape),
    ];

    for (const index of spreadIndices(N, 8)) {
      for (const read of reads) {
        counters.reset();
        await read(pageId(index));
        expect(counters.snapshot().storeReads).toBe(0);
        expect(counters.snapshot().storeRows).toBe(0);
      }
    }

    // Rows examined are the row's degree plus its by-id loads, in closed form.
    counters.reset();
    await forwardOne(reader, adjacency, pageId(1), "page", "parent", "page");
    expect(counters.snapshot().rowsExamined).toBe(3);

    counters.reset();
    await membershipGroups(reader, adjacency, pageId(1), "group", groupShape);
    expect(counters.snapshot().rowsExamined).toBe(2);

    counters.reset();
    await forwardMany(
      reader,
      adjacency,
      pageId(1),
      "page",
      "page",
      pageShape,
      "references",
      "page",
    );
    expect(counters.snapshot().rowsExamined).toBe(1 + REFS_PER_PAGE * 2);

    counters.reset();
    const children = await reverse(
      reader,
      adjacency,
      pageId(0),
      "page",
      pageShape,
      "parent",
      "page",
    );
    expect(counters.snapshot().rowsExamined).toBe(2 * children.length);
    expect(counters.snapshot().indexRows).toBe(children.length);
  });

  it("examines the same rows regardless of workspace size", async () => {
    const measure = async (n: number) => {
      const { workspace, adjacency, reader, counters } = setup(n);
      const page = pageId(1);
      const sample = async (read: (id: string) => unknown): Promise<number> => {
        counters.reset();
        await read(page);
        return counters.snapshot().rowsExamined;
      };
      const result = {
        children: await sample((id) =>
          reverse(reader, adjacency, id, "page", pageShape, "parent", "page"),
        ),
        parent: await sample((id) => forwardOne(reader, adjacency, id, "page", "parent", "page")),
        references: await sample((id) =>
          forwardMany(reader, adjacency, id, "page", "page", pageShape, "references", "page"),
        ),
        groups: await sample((id) => membershipGroups(reader, adjacency, id, "group", groupShape)),
      };
      expect(workspace.counts.pages).toBe(n);
      return result;
    };

    expect(await measure(120)).toEqual(await measure(600));
  });

  it("reads an unknown id as nothing, without scanning", async () => {
    const { replica, adjacency, reader, counters } = setup(N);
    const missing = "page_missing";

    expect(replica.get(missing)).toBeUndefined();
    expect(replica.relationships({ as: "parent", type: "page", targetId: missing })).toEqual([]);
    expect(replica.relationships({ as: "parent", type: "page", sourceId: missing })).toEqual([]);
    expect(replica.memberships({ entityId: missing })).toEqual([]);
    expect(replica.membershipLinks(missing)).toEqual([]);

    counters.reset();
    expect(await reverse(reader, adjacency, missing, "page", pageShape, "parent", "page")).toEqual(
      [],
    );
    expect(counters.snapshot()).toEqual({
      storeReads: 0,
      storeRows: 0,
      indexRows: 0,
      rowsExamined: 0,
    });

    // One by-id miss, not a type scan.
    counters.reset();
    expect(await forwardOne(reader, adjacency, missing, "page", "parent", "page")).toBeUndefined();
    expect(counters.snapshot()).toEqual({
      storeReads: 0,
      storeRows: 0,
      indexRows: 0,
      rowsExamined: 1,
    });
  });
});
