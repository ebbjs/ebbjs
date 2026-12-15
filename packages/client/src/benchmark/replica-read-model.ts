/**
 * Replica read-model benchmark at 10k documents (#503).
 *
 * Measures the shipped materialized replica (`@ebbjs/storage/replica`) against
 * the workspace shape from the epic #495 spike, so #503's numbers are
 * comparable with it: resident metadata footprint, traversal cost (wall-clock and
 * rows touched), search over resident pages, the one-pass projection build, the
 * store-backed body path, patched versus re-run changes, change dispatch, the
 * residency counters a remount and a batch expose, and the replica's retained
 * bytes split by memory category (#966).
 *
 * The replica is seeded directly: one `ReplicaRecord` — a position and a row
 * list — is built in memory and handed to `replica.load(record)`. Seeding
 * through the memory adapter's `set` is O(n²) (the spike measured 507.7 s for
 * 39,999 inserts) and would measure the adapter's write path, not the replica's
 * read path.
 *
 * Run from the repo root: `pnpm client:benchmark`
 * Env: N (documents, default 10000), SAMPLE (sampled ids, default 25),
 *      BODY_BLOCKS (default 120), BODY_CHARS (default 200),
 *      BRANCH (default 10), REFS_PER_PAGE (default 2).
 *
 * Markdown goes to stdout and nothing else; progress and diagnostics to
 * stderr, so the output can be pasted into an issue verbatim.
 */

import { arch, cpus, platform, release } from "node:os";
import { Type } from "@sinclair/typebox";
import { EBB_COMPONENTS, EBB_MODEL_NAME, type Entity, type Update } from "@ebbjs/core";
import { createReplica, DEFAULT_JOURNAL_CAPACITY, jsonBytes } from "@ebbjs/storage/replica";
import type {
  Replica,
  ReplicaBytes,
  ReplicaOptions,
  ReplicaStats,
  ResidencyTimers,
} from "@ebbjs/storage/replica";
import type { ReplicaRecord } from "@ebbjs/storage/types";
import { defineModel, e, ModelRegistry, seedRegistry } from "@ebbjs/schema";

import { fieldComponent, makeHlc } from "@ebbjs/core";
import { emptyQuery, type Query } from "../sync/query";
import { buildReplicaQueryBuilder, type QueryContext } from "../sync/query-builder";
import { createChangeDispatcher } from "../sync/dependency-index";
import { createIndexResolvers, relationIndex } from "../sync/index-resolvers";
import { MEMBERSHIP_INDEX, membershipKeys } from "../sync/membership-index";
import { createQueryResults, type QuerySource } from "../sync/query-results";
import { createReplicaExecutor, executePlan, patchResultRows } from "../sync/query-execute";
import { planQuery } from "../sync/query-plan";
import { forwardMany, forwardOne, membershipGroups, reverse } from "../sync/relationship";
import { createSubscriptionRegistry } from "../sync/subscriptions";
import { recordResultRows, traversalCounter } from "../sync/traversal-counter";
import {
  arrayLength,
  createCounterSet,
  createCountingStore,
  createIndexCounter,
  entityDegree,
  maxOf,
  median,
  minOf,
  measureInactiveResult,
  replicaAdjacency,
  replicaRowReader,
  sampleLatency,
  type CounterSnapshot,
  type CountingStore,
  type LatencySample,
} from "./harness";
import {
  configFromEnv,
  createResidentEntries,
  createWorkspace,
  BODY_TYPE,
  membershipRowId,
  pageId,
  spreadIndices,
  stringField,
  summariseIndexKeys,
  UPDATED_AT_BASE,
  WORKSPACE_GROUP_ID,
  type BenchConfig,
  type RowEntry,
  type Workspace,
} from "./workspace";

// ---------------------------------------------------------------------------
// Config and helpers
// ---------------------------------------------------------------------------

const harnessStart = performance.now();

const config = configFromEnv(process.env);
const log = (message: string): void => {
  process.stderr.write(`[replica-bench] ${message}\n`);
};

const pageShape = Type.Object({ title: Type.String() });
const groupShape = Type.Object({ name: Type.String() });

const HEAP_REPS = 5;
const LOAD_REPS = 5;
/** Cold and resident projection samples per the plan-run table (#962). */
const PROJECTION_REPS = 5;
const LATENCY_BATCHES = 5;
const TRAVERSAL_CALLS_PER_BATCH = 2_000;
const SEARCH_CALLS_PER_BATCH = 10;
/** How many warm re-reads one remount measurement averages over. */
const MOUNT_REMOUNTS = 100;
/** Dispatch fixture: subscriptions indexed, and the size of the batch they see. */
const DISPATCH_ROW_SUBSCRIPTIONS = 4_000;
const DISPATCH_QUERY_SUBSCRIPTIONS = 1_000;
const DISPATCH_CHANGES = 100;
/**
 * The relationship-heavy batch (#961): subscriptions that follow one relation
 * target each, and a batch of link writes from source pages to a few popular
 * targets those subscriptions watch.
 */
const DISPATCH_RELATION_SUBSCRIPTIONS = 1_000;
const DISPATCH_RELATION_CHANGES = 100;
const DISPATCH_RELATION_POPULAR_TARGETS = 10;
/**
 * The membership batch (#1011): projected results that each hold one distinct
 * page, and one membership write.
 */
const DISPATCH_MEMBERSHIP_SUBSCRIPTIONS = 1_000;
/** The #495 spike's one-pass projection build at the same 10k shape. */
const SPIKE_PROJECTION_BUILD_MS = 37.0;

/** Stable Markdown number formatting: no locale-dependent grouping. */
const grouped = (value: number): string =>
  Number.isInteger(value)
    ? value.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",")
    : value.toFixed(0);

const fixed = (value: number, digits: number): string =>
  Number.isFinite(value) ? value.toFixed(digits) : "n/a";

const mb = (bytes: number): string => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
const kb = (bytes: number): string => `${(bytes / 1024).toFixed(1)} KB`;
const pct = (part: number, whole: number): string =>
  whole === 0 ? "n/a" : `${((part / whole) * 100).toFixed(1)}%`;
const usPerCall = (ms: number): string => `${fixed(ms * 1000, 2)} µs`;
const ms = (value: number): string => `${fixed(value, 1)} ms`;
const bytes = (value: number): string => grouped(Math.round(value));

// ---------------------------------------------------------------------------
// Workspace
// ---------------------------------------------------------------------------

log(
  `generating ${config.n.toLocaleString()} pages carrying ${(
    config.n -
    1 +
    config.n * config.refsPerPage
  ).toLocaleString()} edge keys, ${config.n.toLocaleString()} membership rows, ` +
    `${config.bodyBlocks}x${config.bodyChars}-char bodies`,
);
const generateStart = performance.now();
const workspace = createWorkspace(config);
const generateMs = performance.now() - generateStart;
log(`workspace generated in ${ms(generateMs)}`);

const residentEntries = workspace.record.entries;
const store = createCountingStore(workspace.rows);

// ---------------------------------------------------------------------------
// 1a. Footprint — JSON bytes of the resident row list (independent of V8)
// ---------------------------------------------------------------------------

const rowsOfModel = (type: string): readonly RowEntry[] =>
  residentEntries.filter((entry) => entry.model === type);

const pageJson = jsonBytes(rowsOfModel("page"));
// Every platform row is an `ebb` row, so the component is what splits them out.
// A link is not one of them: it is a key of its source page.
const platformEntries = residentEntries.filter((entry) => entry.model === EBB_MODEL_NAME);
const groupJson = jsonBytes(
  platformEntries.filter(
    (entry) =>
      entry.components.includes(EBB_COMPONENTS.membership) ||
      entry.components.includes(EBB_COMPONENTS.group),
  ),
);
const metadataJson = pageJson + groupJson;
// A body's hypothetical weight is its value, which the record does not carry: the
// list below is what a client would retain if every body were held whole.
const bodyJson = workspace.bodyBytes * config.n;
const workspaceJson = metadataJson + bodyJson;

// ---------------------------------------------------------------------------
// 1b. Footprint — heap bytes the replica actually retains
// ---------------------------------------------------------------------------

/** V8's `gc` is a global only under `--expose-gc`; `typeof` is safe either way. */
const heapGc: (() => void) | undefined = typeof gc === "function" ? gc : undefined;

const heapAfterGc = (force: () => void): number => {
  force();
  force();
  return process.memoryUsage().heapUsed;
};

/**
 * Paired heap accounts, every rep inside one measurement window: a fresh
 * fixture record is built and loaded into a probe inside a helper frame, so the
 * fixture objects are gone and the account owns what the replica retains. The
 * index is then dropped while the retained entries stay, and one
 * `Map<id, entry>` is built over those entries as the reference cost of a base
 * map, so entries and the structures built over them can be told apart.
 *
 * The earlier rows-only `Map` baseline reused the workspace's row objects, so
 * it never counted them and the replica figure read as a metadata total when
 * it was indices only.
 */
interface HeapAccounts {
  readonly rows: readonly number[];
  readonly baseMap: readonly number[];
  readonly replica: readonly number[];
  readonly indices: readonly number[];
  readonly total: readonly number[];
}

/**
 * Load a replica from a fresh fixture record in its own frame, so the fixture
 * objects are unreachable when it returns and the replica is charged only for
 * what it retains.
 */
const loadProbe = (
  config: BenchConfig,
  seed: Workspace["record"],
  options: ReplicaOptions,
): Replica => {
  const entries = createResidentEntries(config);
  if (entries.length === 0 || entries.length > seed.entries.length) {
    throw new Error("heap account: built object is not the resident row set");
  }
  const probe = createReplica(options);
  probe.load({ ...seed, entries });
  if (probe.stats().entities !== entries.length) {
    throw new Error("heap account: built object is not the resident row set");
  }
  return probe;
};

/**
 * Load a probe and read back its entries in a frame that ends before the maps
 * are measured, so the replica's own retained entries and its derived maps can
 * be told apart once the probe is unreachable.
 */
const loadRetained = (
  force: () => void,
  config: BenchConfig,
  seed: Workspace["record"],
  options: ReplicaOptions,
): { readonly retained: readonly RowEntry[]; readonly heap: number } => {
  const probe = loadProbe(config, seed, options);
  const retained = probe.toRecord().entries;
  if (probe.stats().entities !== retained.length) {
    throw new Error("heap account: built object is not the resident row set");
  }
  return { retained, heap: heapAfterGc(force) };
};

const measureHeap = (
  force: () => void,
  config: BenchConfig,
  seed: Workspace["record"],
  options: typeof loadOptions,
): HeapAccounts => {
  // The workspace record carries the metadata row entries and the body entries;
  // a body value is the fixture's store's to serve, so a body read is observable
  // as a store read. `entries` is built from the same `residentRowSet` as the
  // record's metadata, so the guard below is one-directional (`>`): an entry
  // builder that grows past the record's set is drift, while the record carrying
  // extra rows (the bodies) is not.
  const recordFor = (entries: readonly RowEntry[]): Workspace["record"] => ({
    ...seed,
    entries,
  });
  const mapOf = (entries: readonly RowEntry[]): ReadonlyMap<string, RowEntry> =>
    new Map(entries.map((entry) => [entry.id, entry]));

  const rowsAccount: number[] = [];
  const baseMapAccount: number[] = [];
  const replicaAccount: number[] = [];
  const indicesAccount: number[] = [];
  const totals: number[] = [];
  // Every account stays pinned for the whole measurement. Freeing a previous
  // rep's account during this rep's forced GC would subtract its bytes from
  // the delta being measured, collapsing it to noise. Only the replica's own
  // entries and the reference base map stay pinned; its derived maps are
  // dropped before the next rep's baseline, so each rep measures one replica.
  const pinned: unknown[] = [];

  // One untimed rep: the first build pays the JIT and inline-cache warm-up and
  // would otherwise read as a systematically larger account.
  const warmEntries = createResidentEntries(config);
  const warmRecord = recordFor(warmEntries);
  const warmBaseMap = mapOf(warmEntries);
  const warmReplica = createReplica(options);
  warmReplica.load(warmRecord);
  heapAfterGc(force);

  for (let rep = 0; rep < HEAP_REPS; rep += 1) {
    const base = heapAfterGc(force);
    // The entries the replica retains are read through the replica inside a
    // helper frame, so the fixture objects it was loaded from are gone and the
    // probe itself is unreachable once the helper returns.
    const { retained, heap: withReplica } = loadRetained(force, config, seed, options);
    const withEntries = heapAfterGc(force);

    const baseMap = mapOf(retained);
    const withBaseMap = heapAfterGc(force);

    if (baseMap.size !== retained.length) {
      throw new Error("heap account: built object is not the resident row set");
    }
    const rowsBytes = withEntries - base;
    const baseMapBytes = withBaseMap - withEntries;
    const replicaBytes = withReplica - withEntries;
    rowsAccount.push(rowsBytes);
    baseMapAccount.push(baseMapBytes);
    replicaAccount.push(replicaBytes);
    indicesAccount.push(replicaBytes - baseMapBytes);
    totals.push(rowsBytes + replicaBytes);
    pinned.push(retained, baseMap);
  }

  if (pinned.length !== HEAP_REPS * 2) throw new Error("heap account: lost an account");
  if (
    warmEntries.length === 0 ||
    warmBaseMap.size !== warmEntries.length ||
    warmReplica.stats().entities !== warmEntries.length
  ) {
    throw new Error("heap account: warm-up is not the resident row set");
  }
  return {
    rows: rowsAccount,
    baseMap: baseMapAccount,
    replica: replicaAccount,
    indices: indicesAccount,
    total: totals,
  };
};

const loadOptions = {
  readComponent: store.read,
  // Disabled so a read stays warm for the whole sweep: every document below is
  // read once, and a second read must not go back to the store.
  residencyTtlMs: 0,
} as const;

const heapAccounts: HeapAccounts | null =
  heapGc === undefined ? null : measureHeap(heapGc, config, workspace.record, loadOptions);

if (heapGc === undefined) {
  process.stderr.write(
    "[replica-bench] gc unavailable (run with NODE_OPTIONS=--expose-gc): " +
      "reporting JSON footprint only, no heap account\n",
  );
}

// ---------------------------------------------------------------------------
// 4. One-pass projection build (measured before the reads below so the
//    replica under test is untouched by the throwaway heap probes)
// ---------------------------------------------------------------------------

const replica: Replica = createReplica(loadOptions);
const copyRecord = (): ReplicaRecord => ({
  ...workspace.record,
  entries: [...workspace.record.entries],
});
const assemblySamples = Array.from({ length: LOAD_REPS }, () => {
  const start = performance.now();
  copyRecord();
  return performance.now() - start;
});

// Settle the throwaway heap accounts so their collection is not charged to the
// build timing (only possible when this process has `gc`).
if (heapGc !== undefined) heapAfterGc(heapGc);

// The first load is the app-startup path. Repeated loads are kept separate:
// each one also tears down the previous base, so they are not a cold build.
const firstLoadStart = performance.now();
replica.load(workspace.record);
const firstLoadMs = performance.now() - firstLoadStart;
const loadSamples = Array.from({ length: LOAD_REPS }, () => {
  const start = performance.now();
  replica.load(workspace.record);
  return performance.now() - start;
});
const loadMedian = median(loadSamples);
const stats: ReplicaStats = replica.stats();
const indexShape = summariseIndexKeys(residentEntries);

// ---------------------------------------------------------------------------
// Self-checks: fail loudly rather than measure a fixture that is not the
// documented shape.
// ---------------------------------------------------------------------------

/** The one component a body row carries: named by its entry, served by the store. */
const bodyComponent = `${BODY_TYPE}/content`;
const indexCounter = createIndexCounter();
const counters = createCounterSet(store, indexCounter);
const reader = replicaRowReader(replica);
const adjacency = indexCounter.adjacency(replicaAdjacency(replica));

const rootChildren = await reverse(
  reader,
  adjacency,
  pageId(0),
  "page",
  pageShape,
  "parent",
  "page",
);
const expectedRootChildren = Math.min(config.branch, config.n - 1);
if (rootChildren.length !== expectedRootChildren) {
  throw new Error(
    `self-check: root has ${rootChildren.length} children, expected ${expectedRootChildren}`,
  );
}
const rootOfFirst = await forwardOne(reader, adjacency, pageId(1), "page", "parent", "page");
if (rootOfFirst?.id !== pageId(0)) {
  throw new Error(`self-check: parent of page_1 is ${rootOfFirst?.id}, expected page_0`);
}
const groupsOfFirst = await membershipGroups(
  reader,
  adjacency,
  pageId(1),
  EBB_MODEL_NAME,
  groupShape,
);
if (groupsOfFirst.length !== 1 || groupsOfFirst[0]?.id !== WORKSPACE_GROUP_ID) {
  throw new Error("self-check: page_1 is not filed in exactly the workspace group");
}
if (stats.entities !== workspace.counts.recordRows) {
  throw new Error(
    `self-check: replica holds ${stats.entities} rows, fixture generates ${workspace.counts.recordRows}`,
  );
}
// #977: the record is a row list, so a body row is in it and its value is not.
const bodyRowsHeld = stats.byModel[BODY_TYPE] ?? 0;
if (bodyRowsHeld !== workspace.counts.bodyRows) {
  throw new Error(
    `self-check: the loaded row list holds ${bodyRowsHeld} of ${workspace.counts.bodyRows} body rows`,
  );
}
const firstBodyId = workspace.bodyIds[0];
if (firstBodyId === undefined) throw new Error("self-check: fixture produced no body row");
if (replica.isComponentResident(firstBodyId, bodyComponent)) {
  throw new Error("self-check: a body value is resident after load");
}
counters.reset();
await forwardOne(reader, adjacency, pageId(1), "page", "parent", "page");
const probeCounters = counters.snapshot();
if (probeCounters.storeReads !== 0) {
  throw new Error(
    `self-check: forwardOne read ${probeCounters.storeReads} store rows; the replica should own them`,
  );
}

// ---------------------------------------------------------------------------
// 2. Traversal cost
// ---------------------------------------------------------------------------

interface ReadCase {
  readonly label: string;
  /** Returns the query builder's thenable directly; the sampler awaits it. */
  readonly read: (id: string) => unknown;
  readonly degreeOf: (value: unknown) => number;
}

const sampleIds = spreadIndices(config.n, config.sample).map(pageId);

type RowReader = (id: string) => Promise<Entity | null>;

/**
 * The four accessor cases the store-backed table mirrors. Both tables build
 * from here, so swapping the by-id reader cannot drift a reader from the cases
 * it mirrors.
 */
const casesWithReader = (readRow: RowReader): readonly [ReadCase, ReadCase, ReadCase, ReadCase] => [
  {
    label: "`reverse` — children (`parent` target)",
    read: (id) => reverse(readRow, adjacency, id, "page", pageShape, "parent", "page"),
    degreeOf: arrayLength,
  },
  {
    label: "`forwardOne` — parent (`parent` source)",
    read: (id) => forwardOne(readRow, adjacency, id, "page", "parent", "page"),
    degreeOf: entityDegree,
  },
  {
    label: "`forwardMany` — references (`references` source)",
    read: (id) =>
      forwardMany(readRow, adjacency, id, "page", "page", pageShape, "references", "page"),
    degreeOf: arrayLength,
  },
  {
    label: "`membershipGroups` — groups",
    read: (id) => membershipGroups(readRow, adjacency, id, EBB_MODEL_NAME, groupShape),
    degreeOf: arrayLength,
  },
];

const [childrenCase, parentCase, referencesCase, groupsCase] = casesWithReader(reader);

const accessorCases: readonly ReadCase[] = [
  childrenCase,
  parentCase,
  {
    label: "`reverse` — backlinks (`references` target)",
    read: (id) => reverse(reader, adjacency, id, "page", pageShape, "references", "page"),
    degreeOf: arrayLength,
  },
  referencesCase,
  groupsCase,
];

const countIndexRows = <T extends readonly unknown[]>(rows: T): T => {
  indexCounter.record(rows);
  return rows;
};

const directCases: readonly ReadCase[] = [
  {
    label: "`relationships` — children (`targetId`)",
    read: async (id) =>
      countIndexRows(replica.relationships({ as: "parent", type: "page", targetId: id })),
    degreeOf: arrayLength,
  },
  {
    label: "`relationships` — backlinks (`targetId`)",
    read: async (id) =>
      countIndexRows(replica.relationships({ as: "references", type: "page", targetId: id })),
    degreeOf: arrayLength,
  },
  {
    label: "`relationships` — parent targets (`sourceId`, the row's link component)",
    read: async (id) =>
      countIndexRows(replica.relationships({ as: "parent", type: "page", sourceId: id })),
    degreeOf: arrayLength,
  },
  {
    label: "`relationships` — reference targets (`sourceId`, the row's link component)",
    read: async (id) =>
      countIndexRows(replica.relationships({ as: "references", type: "page", sourceId: id })),
    degreeOf: arrayLength,
  },
  {
    label: "`memberships` — groups (`entityId`)",
    read: async (id) => countIndexRows(replica.memberships({ entityId: id })),
    degreeOf: arrayLength,
  },
  {
    label: "`membershipLinks` — membership rows (`entityId`)",
    read: async (id) => countIndexRows(replica.membershipLinks(id)),
    degreeOf: arrayLength,
  },
];

const storageCases = casesWithReader(store.read);

const measureReads = async (cases: readonly ReadCase[]): Promise<readonly LatencySample[]> => {
  const samples: LatencySample[] = [];
  for (const readCase of cases) {
    samples.push(
      await sampleLatency(readCase.read, {
        ids: sampleIds,
        batches: LATENCY_BATCHES,
        callsPerBatch: TRAVERSAL_CALLS_PER_BATCH,
        counters,
        degreeOf: readCase.degreeOf,
      }),
    );
  }
  return samples;
};

log(`timing ${accessorCases.length + directCases.length + storageCases.length} traversal reads`);
const accessorSamples = await measureReads(accessorCases);
const directSamples = await measureReads(directCases);
const storageSamples = await measureReads(storageCases);

// ---------------------------------------------------------------------------
// 3. Search over resident pages
// ---------------------------------------------------------------------------

const needle = "Document 4";
const equalityQuery: Query = {
  source: "page",
  groups: [
    [{ kind: "field", field: "updated_at", value: UPDATED_AT_BASE + Math.floor(config.n / 2) }],
  ],
  order: null,
  limit: null,
  joins: [],
};
const executor = createReplicaExecutor(replica);
const titleOf = (entity: Entity): string => stringField(entity, "title") ?? "";
const pageRowsHeld = stats.byModel["page"] ?? 0;

const searchCases: readonly ReadCase[] = [
  {
    label: `title substring scan — \`replica.iterate("page")\` + \`includes("${needle}")\``,
    read: async () => replica.iterate("page").filter((row) => titleOf(row).includes(needle)),
    degreeOf: arrayLength,
  },
  {
    label: "`executePlan` — field equality (`updated_at`)",
    read: async () => executePlan(planQuery(equalityQuery), executor),
    degreeOf: arrayLength,
  },
  {
    label: "`executePlan` — whole-type scan (no predicate)",
    read: async () => executePlan(planQuery(emptyQuery("page")), executor),
    degreeOf: arrayLength,
  },
];

log("timing search over resident pages");
const searchSamples: LatencySample[] = [];
for (const searchCase of searchCases) {
  searchSamples.push(
    await sampleLatency(searchCase.read, {
      ids: ["page"],
      batches: LATENCY_BATCHES,
      callsPerBatch: SEARCH_CALLS_PER_BATCH,
      counters,
      degreeOf: searchCase.degreeOf,
    }),
  );
}

// ---------------------------------------------------------------------------
// 5. Held bodies
// ---------------------------------------------------------------------------

const bodySample = workspace.bodyIds.slice(0, Math.min(100, workspace.bodyIds.length));
const primaryBody = bodySample[0];
if (primaryBody === undefined) throw new Error("fixture produced no store-backed bodies");
const bodyComponents = [bodyComponent];

// Warm the read path so the first timed read is not JIT + first-read.
for (const id of bodySample.slice(0, 3)) await replica.read(id, bodyComponents);

const readSamples: number[] = [];
let coldReads = 0;
for (const id of bodySample) {
  store.reset();
  const start = performance.now();
  const loaded = await replica.read(id, bodyComponents);
  readSamples.push(performance.now() - start);
  coldReads = Math.max(coldReads, store.snapshot().calls);
  if (loaded === null) throw new Error(`store-backed body self-check: ${id} did not read`);
}
const readMedian = median(readSamples);

// The warm path: a read inside the grace period installs nothing and reads
// nothing, which is what a remount costs.
store.reset();
await replica.read(primaryBody, bodyComponents);
const warmReads = store.snapshot().calls;

// A remount is the same read again after the projection released its hold;
// the grace period is what makes it free. Count the store reads over several
// remounts rather than reading one sample as a rate.
store.reset();
for (let remount = 0; remount < MOUNT_REMOUNTS; remount += 1) {
  const loaded = await replica.read(primaryBody, bodyComponents);
  if (loaded === null) throw new Error("remount self-check: the warm body did not read");
}
const remountReads = store.snapshot().calls / MOUNT_REMOUNTS;

// A mounted row subscription holds the same value under a live hold. The
// registry is the shipped one; the test is whether a live hold is visible.
const mounted = createSubscriptionRegistry(replica);
const mountedBody = mounted.open({ kind: "row", row: primaryBody, components: bodyComponents });
const mountedResidency = replica.stats().residency;
mountedBody.release();
mounted.close();

// Let the released holds age a little so the oldest-in-grace counter has a
// non-zero age to report.
await new Promise((resolve) => setTimeout(resolve, 20));
// The row is in the record either way; what the reads install is the value, so
// this counts bodies whose `page_content/content` is in memory.
const bodiesResident = bodySample.filter((id) =>
  replica.isComponentResident(id, bodyComponent),
).length;
const bodyResidency = replica.stats().residency;
if (coldReads !== 1) {
  throw new Error(`store-backed body self-check: cold read touched ${coldReads} store rows`);
}
if (warmReads !== 0) {
  throw new Error(`store-backed body self-check: a warm read touched ${warmReads} store rows`);
}
if (bodiesResident < bodySample.length) {
  throw new Error(
    `store-backed body self-check: ${bodiesResident} of ${bodySample.length} body values stayed resident`,
  );
}
if (bodyResidency.held !== 0) {
  throw new Error(`store-backed body self-check: ${bodyResidency.held} holds outlived their read`);
}
if (remountReads !== 0) {
  throw new Error(`store-backed body self-check: a remount read ${remountReads} store rows`);
}
if (mountedResidency.held < 1) {
  throw new Error("store-backed body self-check: a mounted subscription held no hold");
}

// ---------------------------------------------------------------------------
// 6. Patched result changes (#942)
// ---------------------------------------------------------------------------

/**
 * One change workload, measured through the shipped results view (#942).
 *
 * "Rows examined" is `traversalCounter.resultRowsRead`: the shipped counter the
 * replica executor records into, so a re-run adds every row its plan scan
 * materialized and a patch adds the rows it re-read by id. A row subscription's
 * consumer re-reads its one row per change, which is counted the same way.
 * "Re-runs" and "patches" are this benchmark's own count of the source calls
 * the results view made, one per change at most. A row subscription has no patch path:
 * its one row read per change is counted as a re-read, not a patch.
 */
interface ChangeWorkload {
  readonly label: string;
  readonly changes: number;
  readonly runs: number;
  readonly patches: number;
  /** Row re-reads for a workload that has no patch path, such as a row subscription. */
  readonly reReads: number;
  /** How the per-change read is labelled: a patch, or a re-read of the one row. */
  readonly perChange: "patch" | "re-read";
  readonly rowsExamined: number;
  /**
   * Median time inside the source call a change caused: the plan run
   * (scan + order + project) or the one-row re-projection. The replica's
   * write path is measured once and quoted separately, because it costs the
   * same whether or not a result is watching.
   */
  readonly medianReadMs: number;
}

interface PageResultRow {
  readonly id: string;
  readonly title: string;
}

/** The projection a run and a patch share, so the two cannot drift. */
const pageResult = (entity: Entity): PageResultRow => ({
  id: entity.id,
  title: stringField(entity, "title") ?? "",
});

/**
 * A rows query over the benchmark replica, run through the results view: the
 * shipped plan and the shipped executor, so a re-run really does scan the
 * source type and a patch really does read the changed rows by id. The store
 * above it is the shipped
 * patch dispatcher; only the source is local because the benchmark has no
 * client schema to lower a builder chain through.
 */
const countedSource = (query: Query, withPatch = true) => {
  const plan = planQuery(query);
  const runs: number[] = [];
  const patches: number[] = [];
  const source: QuerySource<PageResultRow> = {
    ready: (): void => {},
    isReady: (): boolean => true,
    execute: (): readonly PageResultRow[] => {
      const start = performance.now();
      const rows = executePlan(plan, createReplicaExecutor(replica)).map(pageResult);
      runs.push(performance.now() - start);
      return rows;
    },
  };
  // Without the hook the results view re-runs every relevant change: the behaviour a
  // source that cannot patch keeps, and the "before" this change is measured
  // against.
  if (withPatch) {
    source.patch = (ids: readonly string[]): readonly PageResultRow[] | null => {
      const start = performance.now();
      const executor = createReplicaExecutor(replica);
      const rows = ids.flatMap((id) => {
        const found = executor.get(id);
        return found === undefined ? [] : [found];
      });
      const projected = rows.length === ids.length ? rows.map(pageResult) : null;
      patches.push(performance.now() - start);
      return projected;
    };
  }
  return { source, runs, patches };
};

/**
 * Changes are delivered straight into the replica, which is what the sync
 * stream does: the revision journal is the only thing a retained result reads.
 */
let benchPosition = 0;

const deliverPageTitle = (pageIndex: number): void => {
  benchPosition += 1;
  replica.ingest(
    {
      id: `a_bench_${benchPosition}`,
      actor_id: "bench",
      hlc: makeHlc(benchPosition),
      gsn: benchPosition,
      updates: [],
    },
    [
      {
        id: `u_bench_${benchPosition}`,
        subject_id: pageId(pageIndex),
        component: "page/title",
        method: "replace",
        data: {
          value: `Renamed ${benchPosition}`,
          update_id: `u_bench_${benchPosition}`,
          hlc: makeHlc(benchPosition),
        },
      },
    ],
    benchPosition,
  );
};

const deliverPageUpdatedAt = (pageIndex: number): void => {
  benchPosition += 1;
  replica.ingest(
    {
      id: `a_bench_${benchPosition}`,
      actor_id: "bench",
      hlc: makeHlc(benchPosition),
      gsn: benchPosition,
      updates: [],
    },
    [
      {
        id: `u_bench_${benchPosition}`,
        subject_id: pageId(pageIndex),
        component: "page/updated_at",
        method: "replace",
        data: {
          value: UPDATED_AT_BASE + config.n + benchPosition,
          update_id: `u_bench_${benchPosition}`,
          hlc: makeHlc(benchPosition),
        },
      },
    ],
    benchPosition,
  );
};

/** A page row entering the model: a membership change, which always re-runs. */
const deliverNewPage = (pageIndex: number): void => {
  benchPosition += 1;
  const id = `page_bench_${pageIndex}`;
  replica.ingest(
    {
      id: `a_bench_${benchPosition}`,
      actor_id: "bench",
      hlc: makeHlc(benchPosition),
      gsn: benchPosition,
      updates: [],
    },
    [
      {
        id: `u_bench_${benchPosition}_create`,
        subject_id: id,
        model: "page",
        method: "create",
        data: null,
        hlc: makeHlc(benchPosition),
      },
      {
        id: `u_bench_${benchPosition}_title`,
        subject_id: id,
        component: "page/title",
        method: "replace",
        data: {
          value: `New ${benchPosition}`,
          update_id: `u_bench_${benchPosition}`,
          hlc: makeHlc(benchPosition),
        },
      },
    ],
    benchPosition,
  );
};

/**
 * Prime one retained result, then time one change at a time and count what the
 * results view did with it. The priming run is excluded from every counter and from
 * the timing, so each row is a per-change cost.
 */
const measureChanges = (
  label: string,
  query: Query,
  change: (index: number) => void,
  changes: number,
  options: { readonly patch?: boolean } = {},
): ChangeWorkload => {
  const registry = createSubscriptionRegistry(replica);
  const results = createQueryResults(replica, registry);
  const { source, runs, patches } = countedSource(query, options.patch ?? true);
  const store = results.watch("rows", query, source);
  const detach = store.subscribe(() => {
    /* the result is read back through the snapshot */
  });
  const primed = store.getSnapshot();
  if (primed.status !== "current" || primed.data === undefined) {
    throw new Error(`${label}: the priming run did not settle`);
  }
  // The priming run is not a change: it is excluded from every counter and
  // from the timing, so each row is a per-change cost.
  runs.length = 0;
  patches.length = 0;

  traversalCounter.reset();
  for (let index = 0; index < changes; index += 1) change(index);
  const examined = traversalCounter.resultRowsRead;
  const settled = store.getSnapshot();
  if (settled.status !== "current") throw new Error(`${label}: a change left the result stale`);

  detach();
  registry.close();
  return {
    label,
    changes,
    runs: runs.length,
    patches: patches.length,
    reReads: 0,
    perChange: "patch",
    rowsExamined: examined / changes,
    medianReadMs: median([...runs, ...patches]),
  };
};

/**
 * A row subscription (#942): the consumer re-reads its one row per change, the
 * same read `namespace.ts`'s `subscribeToEntity` performs.
 */
const measureRowSubscription = (changes: number): ChangeWorkload => {
  const registry = createSubscriptionRegistry(replica);
  const rowId = pageId(Math.floor(config.n / 2));
  const subscription = registry.open({ kind: "row", row: rowId });
  let reads = 0;
  const readSamples: number[] = [];
  subscription.onChange(() => {
    const start = performance.now();
    const row = replica.get(rowId);
    readSamples.push(performance.now() - start);
    if (row === undefined) return;
    reads += 1;
    recordResultRows(1);
  });

  traversalCounter.reset();
  for (let index = 0; index < changes; index += 1) {
    deliverPageTitle(Math.floor(config.n / 2));
  }
  const examined = traversalCounter.resultRowsRead;
  subscription.release();
  registry.close();
  return {
    label:
      "row subscription — projected `title` edit on the subscribed row (one row re-read, no patch)",
    changes,
    runs: 0,
    patches: 0,
    reReads: reads,
    perChange: "re-read",
    rowsExamined: examined / changes,
    medianReadMs: median(readSamples),
  };
};

const CHANGE_ITERATIONS = 200;
const RE_RUN_ITERATIONS = 20;
const middlePage = Math.floor(config.n / 2);

log("timing patched and re-run result changes");
const changeWorkloads: readonly ChangeWorkload[] = [
  measureChanges(
    "rows query — projected `title` edit, before #942 (every change re-runs)",
    emptyQuery("page"),
    (index) => deliverPageTitle(spreadIndices(config.n, RE_RUN_ITERATIONS)[index] ?? middlePage),
    RE_RUN_ITERATIONS,
    { patch: false },
  ),
  measureChanges(
    "rows query — projected `title` edit (patch)",
    emptyQuery("page"),
    (index) => deliverPageTitle(spreadIndices(config.n, CHANGE_ITERATIONS)[index] ?? middlePage),
    CHANGE_ITERATIONS,
  ),
  measureChanges(
    "rows query — a page row enters (membership, re-run)",
    emptyQuery("page"),
    deliverNewPage,
    RE_RUN_ITERATIONS,
  ),
  measureChanges(
    "rows query — predicate `updated_at` edit (re-run)",
    {
      ...emptyQuery("page"),
      groups: [[{ kind: "field", field: "updated_at", value: UPDATED_AT_BASE }]],
    },
    deliverPageUpdatedAt,
    RE_RUN_ITERATIONS,
  ),
  measureChanges(
    "ordered rows query — projected `title` edit (re-run)",
    { ...emptyQuery("page"), order: { field: "updated_at", direction: "asc" } },
    (index) => deliverPageTitle(spreadIndices(config.n, RE_RUN_ITERATIONS)[index] ?? middlePage),
    RE_RUN_ITERATIONS,
  ),
  measureRowSubscription(CHANGE_ITERATIONS),
];

/**
 * The replica's write path on this fixture: what ingesting one action costs
 * whether or not a result is watching. It is quoted once because it is not part
 * of a re-run's or a patch's read cost, but it dominates a change's wall clock.
 */
const writePathMs = (() => {
  const samples: number[] = [];
  for (let index = 0; index < RE_RUN_ITERATIONS; index += 1) {
    const start = performance.now();
    deliverPageTitle(Math.floor(config.n / 2));
    samples.push(performance.now() - start);
  }
  return median(samples);
})();

/**
 * What splicing one row into a retained result costs beyond reading it: the
 * patch keeps the array order by rebuilding the result, which is O(result).
 */
const spliceMs = (() => {
  const registry = createSubscriptionRegistry(replica);
  const results = createQueryResults(replica, registry);
  const { source } = countedSource(emptyQuery("page"));
  const store = results.watch("rows", emptyQuery("page"), source);
  const detach = store.subscribe(() => {});
  const data = store.getSnapshot().data ?? [];
  const first = data[0];
  if (first === undefined) throw new Error("splice measurement: no primed result");
  const samples: number[] = [];
  for (let index = 0; index < CHANGE_ITERATIONS; index += 1) {
    const start = performance.now();
    patchResultRows(data, [{ ...first, title: `spliced ${index}` }]);
    samples.push(performance.now() - start);
  }
  detach();
  registry.close();
  return median(samples);
})();

// ---------------------------------------------------------------------------
// 1c. Bodies: a row in the record, a value only when the log applies one
// ---------------------------------------------------------------------------

/** What one body case holds: rows in the row list, and the value bytes in memory. */
interface BodyHolding {
  readonly rows: number;
  /** Body rows whose `page_content/content` value is in memory. */
  readonly residentValues: number;
  /** JSON bytes of those values; 0 when no body is resident. */
  readonly valueBytes: number;
}

/** The record's own body entries: the rows whose values the store serves. */
const bodyEntries = (): readonly RowEntry[] =>
  workspace.record.entries.filter((entry) => entry.model === BODY_TYPE);

/**
 * What a replica holds of the fixture's bodies, read the way memory shows it:
 * the row is there, and the value is there only if it was applied rather than
 * read from the store.
 */
const heldBodies = (probe: Replica): BodyHolding => {
  let residentValues = 0;
  let valueBytes = 0;
  for (const id of workspace.bodyIds) {
    const value = probe.get(id)?.data.fields["content"];
    if (value === undefined) continue;
    residentValues += 1;
    valueBytes += jsonBytes(value);
  }
  return {
    rows: probe.stats().byModel[BODY_TYPE] ?? 0,
    residentValues,
    valueBytes,
  };
};

/**
 * #977: a body **in the record** is not resident.
 *
 * The record is the row list, so a body row is in it — in `stats().byModel`,
 * findable by id — and its entry names `page_content/content` with no value.
 * Loading the record therefore retains the body rows and none of their bytes,
 * which is what makes a cold start cheap and what #966's full-row snapshot
 * could not do.
 */
const measureRecordBodies = (): BodyHolding & { readonly replicaBytes: ReplicaBytes } => {
  const entries = bodyEntries();
  if (entries.length === 0) throw new Error("record-body measurement: no body entries");
  const named = entries.filter((entry) => entry.components.includes(bodyComponent));
  if (named.length !== entries.length) {
    throw new Error(
      `record-body measurement: ${named.length} of ${entries.length} body entries name ${bodyComponent}`,
    );
  }
  if (entries.some((entry) => entry.fields["content"] !== undefined)) {
    throw new Error("record-body measurement: a body entry carries a value");
  }

  const fromRecord = createReplica(loadOptions);
  fromRecord.load(workspace.record);
  const held = heldBodies(fromRecord);
  if (held.rows !== entries.length) {
    throw new Error(
      `record-body measurement: the loaded row list holds ${held.rows} of ${entries.length} body rows`,
    );
  }
  if (held.residentValues !== 0 || held.valueBytes !== 0) {
    throw new Error(
      `record-body measurement: ${held.residentValues} body values (${grouped(
        held.valueBytes,
      )} bytes) survived the load`,
    );
  }
  return { ...held, replicaBytes: fromRecord.bytes() };
};

/** A manual clock and timer queue, so the benchmark can advance past grace. */
const createManualClock = (): {
  readonly timers: ResidencyTimers;
  readonly now: () => number;
  advance(ms: number): void;
} => {
  let clock = 0;
  let nextId = 1;
  const tasks = new Map<number, { at: number; fn: () => void }>();
  const timers: ResidencyTimers = {
    setTimeout: (fn, delayMs) => {
      const id = nextId++;
      tasks.set(id, { at: clock + delayMs, fn });
      return id;
    },
    clearTimeout: (handle) => {
      tasks.delete(handle as unknown as number);
    },
  };
  return {
    timers,
    now: () => clock,
    advance: (ms) => {
      const target = clock + ms;
      for (;;) {
        const due = [...tasks.entries()]
          .filter(([, task]) => task.at <= target)
          .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (due === undefined) break;
        tasks.delete(due[0]);
        clock = due[1].at;
        due[1].fn();
      }
      clock = target;
    },
  };
};

/**
 * A body **applied by a live ingest** enters grace directly, and after its
 * grace period no hold is needed for it to leave. The same rows arrive the
 * way a synced body does — a create, then one map `merge` carrying the body —
 * so the replica applies the value. No hold owns it, so the grace period
 * takes it back and the row stays (#972 closes the #957 gap).
 */
const measureAppliedBodies = (): BodyHolding & {
  readonly preGrace: BodyHolding;
  readonly replicaBytes: ReplicaBytes;
} => {
  const bodies = workspace.bodyIds.flatMap((id) => {
    const entity = workspace.rows.get(id);
    return entity === undefined ? [] : [entity];
  });
  if (bodies.length === 0) throw new Error("applied-body measurement: no body rows");

  const clock = createManualClock();
  const applied = createReplica({
    residencyTtlMs: 1_000,
    timers: clock.timers,
    now: clock.now,
  });
  let position = 0;
  for (const body of bodies) {
    const content = body.data.fields["content"];
    if (content === undefined) {
      throw new Error(`applied-body measurement: ${body.id} has no body`);
    }
    position += 1;
    const hlc = makeHlc(position);
    const updates: readonly Update[] = [
      {
        id: `u_body_${position}_create`,
        subject_id: body.id,
        model: BODY_TYPE,
        method: "create",
        hlc,
        data: null,
      },
      {
        id: `u_body_${position}_content`,
        subject_id: body.id,
        component: bodyComponent,
        method: "merge",
        data: content,
      },
    ];
    applied.ingest(
      { id: `a_body_${position}`, actor_id: "bench", hlc, gsn: position, updates: [] },
      updates,
      position,
    );
  }

  const preGrace = heldBodies(applied);
  if (preGrace.rows !== bodies.length) {
    throw new Error(
      `applied-body measurement: ${preGrace.rows} of ${bodies.length} body rows are resident`,
    );
  }
  if (preGrace.residentValues !== bodies.length) {
    throw new Error(
      `applied-body measurement: ${preGrace.residentValues} of ${bodies.length} applied body values are resident before grace`,
    );
  }
  const before = applied.stats().residency;
  if (before.held !== 0 || before.inGrace !== bodies.length || before.timers !== bodies.length) {
    throw new Error("applied-body measurement: an applied map body did not enter grace");
  }

  clock.advance(1_000);

  const held = heldBodies(applied);
  if (held.rows !== bodies.length) {
    throw new Error(
      `applied-body measurement: ${held.rows} of ${bodies.length} body rows stayed after grace`,
    );
  }
  if (held.residentValues !== 0 || held.valueBytes !== 0) {
    throw new Error(
      `applied-body measurement: ${held.residentValues} of ${bodies.length} applied body values survived grace`,
    );
  }
  const stats = applied.stats();
  if (
    stats.residency.held !== 0 ||
    stats.residency.inGrace !== 0 ||
    stats.residency.resident !== 0 ||
    stats.residency.timers !== 0
  ) {
    throw new Error("applied-body measurement: residency counters did not clear after grace");
  }
  return { ...held, preGrace, replicaBytes: applied.bytes() };
};

const recordBodies = measureRecordBodies();
const appliedBodies = measureAppliedBodies();

// ---------------------------------------------------------------------------
// 7. Change dispatch (#938)
// ---------------------------------------------------------------------------

/**
 * The shipped dispatcher over the benchmark replica, with subscriptions
 * registered the way the registry registers them: row watchers on distinct
 * rows, and query readers on one component. One Action delivers a batch of
 * changes; the dispatcher's own counters say what finding the touched entries
 * cost, and the scan work those indices replace.
 */
const measureDispatch = (): {
  readonly subscriptions: number;
  readonly changes: number;
  readonly touched: number;
  readonly lookups: number;
  readonly scanWork: number;
} => {
  const rowSubscriptions = Math.min(DISPATCH_ROW_SUBSCRIPTIONS, config.n);
  const changes = Math.min(DISPATCH_CHANGES, config.n);
  const dispatcher = createChangeDispatcher<{ readonly id: number }>({
    journal: replica,
    indices: {},
    onChange: () => {},
  });
  for (let index = 0; index < rowSubscriptions; index += 1) {
    dispatcher.add({ id: index }, { rows: [pageId(index)] });
  }
  for (let index = 0; index < DISPATCH_QUERY_SUBSCRIPTIONS; index += 1) {
    dispatcher.add(
      { id: rowSubscriptions + index },
      { components: ["page/title"], sources: ["page"] },
    );
  }
  const updates = Array.from({ length: changes }, (_, index) => {
    benchPosition += 1;
    const updateId = `u_dispatch_${benchPosition}`;
    return {
      id: updateId,
      subject_id: pageId(index),
      component: "page/title" as const,
      method: "replace" as const,
      data: { value: `Dispatch ${index}`, update_id: updateId, hlc: makeHlc(benchPosition) },
    };
  });
  benchPosition += 1;
  replica.ingest(
    {
      id: `a_dispatch_${benchPosition}`,
      actor_id: "bench",
      hlc: makeHlc(benchPosition),
      gsn: benchPosition,
      updates: [],
    },
    updates,
    benchPosition,
  );
  const stats = dispatcher.stats();
  const subscriptions = dispatcher.size();
  dispatcher.close();
  return {
    subscriptions,
    changes,
    touched: stats.touched,
    lookups: stats.lookups,
    scanWork: stats.scanWork,
  };
};

const dispatch = measureDispatch();

/**
 * The relationship-heavy batch #961 measures: a subscription per relation
 * target, then one batch of link writes that each add a `parent` edge from a
 * distinct source page to one of a few popular targets those subscriptions
 * watch. Before the index, a join read `ebb/link` and the target model whole,
 * so every link write touched every subscription. The relation index keys each
 * subscription on its own target, and the journal's edge delta names the target
 * a write added, so the batch resolves to the popular targets plus each changed
 * source row — and no source is itself a watched target, so the row key adds no
 * subscription. #961's resolver answered `null` for a link write and would fall
 * back to every reader of the relation on this batch.
 */
const measureRelationDispatch = (): {
  readonly subscriptions: number;
  readonly changes: number;
  readonly beforeTouched: number;
  readonly afterTouched: number;
  readonly afterLookups: number;
} => {
  const subscriptions = Math.min(DISPATCH_RELATION_SUBSCRIPTIONS, config.n);
  const popularCount = Math.min(DISPATCH_RELATION_POPULAR_TARGETS, subscriptions);
  const relation = relationIndex("parent", "page");
  /** One distinct target per subscription, spread across the id space. */
  const targetFor = (index: number): string =>
    pageId(Math.floor(((index + 0.5) * config.n) / subscriptions));
  const popularFor = (index: number): string =>
    targetFor(Math.floor((index * subscriptions) / popularCount));
  const watched = new Set(Array.from({ length: subscriptions }, (_, index) => targetFor(index)));
  const wanted = Math.min(DISPATCH_RELATION_CHANGES, subscriptions);
  // A source should not be a watched target: its own row key would otherwise
  // touch the subscription that watches it and inflate the count. If the
  // fixture is small enough that every row is watched, fall back to any rows so
  // the batch still reports a real count rather than an empty one.
  const everyIndex = Array.from({ length: config.n }, (_, index) => index);
  const unwatched = everyIndex.filter((index) => !watched.has(pageId(index)));
  const sourceIndices = (unwatched.length >= wanted ? unwatched : everyIndex).slice(0, wanted);
  const changes = sourceIndices.length;
  /**
   * A popular target the source does not already point at, so every write moves
   * an edge and journals a delta. A no-op write states an empty movement, which
   * resolves to the changed row alone and would shrink the batch's real breadth.
   */
  const addedTargetFor = (index: number): string => {
    const source = pageId(sourceIndices[index] ?? 0);
    const existing = replica.relationships({ as: "parent", type: "page", sourceId: source });
    for (let step = 0; step < popularCount; step += 1) {
      const candidate = popularFor((index + step) % popularCount);
      if (!existing.includes(candidate)) return candidate;
    }
    return popularFor(index % popularCount);
  };
  const before = createChangeDispatcher<{ readonly id: number }>({
    journal: replica,
    onChange: () => {},
  });
  const after = createChangeDispatcher<{ readonly id: number }>({
    journal: replica,
    indices: createIndexResolvers(),
    onChange: () => {},
  });
  for (let index = 0; index < subscriptions; index += 1) {
    // Before #961: the predicate read declared `ebb/link`.
    before.add({ id: index }, { components: ["ebb/link"] });
    after.add({ id: index }, { indices: [{ index: relation, key: targetFor(index) }] });
  }
  const updates = sourceIndices.map((sourceIndex, index) => {
    benchPosition += 1;
    const updateId = `u_relation_${benchPosition}`;
    return {
      id: updateId,
      subject_id: pageId(sourceIndex),
      component: "ebb/link" as const,
      method: "merge" as const,
      data: {
        map: {
          parent: {
            map: {
              page: {
                map: {
                  [addedTargetFor(index)]: {
                    value: true,
                    update_id: updateId,
                    hlc: makeHlc(benchPosition),
                  },
                },
              },
            },
          },
        },
      },
    };
  });
  benchPosition += 1;
  replica.ingest(
    {
      id: `a_relation_${benchPosition}`,
      actor_id: "bench",
      hlc: makeHlc(benchPosition),
      gsn: benchPosition,
      updates: [],
    },
    updates,
    benchPosition,
  );
  const beforeStats = before.stats();
  const afterStats = after.stats();
  before.close();
  after.close();
  return {
    subscriptions,
    changes,
    beforeTouched: beforeStats.touched,
    afterTouched: afterStats.touched,
    afterLookups: afterStats.lookups,
  };
};

const relationDispatch = measureRelationDispatch();

/** What one membership batch cost, before and after #1011. */
interface MembershipDispatchBatch {
  /** Changes one Action delivered; each case is a single membership write. */
  readonly changes: number;
  readonly beforeTouched: number;
  readonly afterTouched: number;
  readonly afterLookups: number;
  /** The keys the membership resolver named for the batch, one answer per change. */
  readonly resolved: readonly (readonly string[] | null)[];
}

/**
 * The membership batch #962's acceptance asks for (#1011, ADR 0005): projected
 * results that each hold one distinct page, then a batch of its own per case.
 *
 * Before #1011 a projected-row result declared `ebb/membership` — an exact
 * component, so `compileReadComponents` also made it a reader of the `ebb` row
 * set — and any membership write touched every one of them. A result now
 * declares `membership:<entityId>` for each row it holds, so a write to an
 * entity no result holds touches none and a refile touches the one result
 * holding that entity. Both cases are measured: the number is the point.
 */
const measureMembershipDispatch = (): {
  readonly subscriptions: number;
  readonly unrelated: MembershipDispatchBatch;
  readonly refile: MembershipDispatchBatch;
} => {
  const subscriptions = Math.min(DISPATCH_MEMBERSHIP_SUBSCRIPTIONS, config.n);
  /** One distinct projected page per subscription, spread across the id space. */
  const heldIndexOf = (index: number): number =>
    Math.floor(((index + 0.5) * config.n) / subscriptions);
  const heldIndices = Array.from({ length: subscriptions }, (_, index) => heldIndexOf(index));
  const held = new Set(heldIndices.map(pageId));
  if (held.size !== subscriptions) {
    throw new Error(
      `membership dispatch: ${held.size} distinct pages for ${subscriptions} subscriptions`,
    );
  }
  const refiledIndex = heldIndexOf(Math.floor(subscriptions / 2));
  const refiledPage = pageId(refiledIndex);
  // The first page id past the fixture's pages: no subscription can hold it.
  const unheldPage = pageId(config.n);
  const unheldRow = membershipRowId(config.n);
  const refiledGroup = `${WORKSPACE_GROUP_ID}_refile`;

  /** The group a refile moves into, so the membership row names a real group. */
  benchPosition += 1;
  const groupUpdateId = `u_bench_${benchPosition}`;
  replica.ingest(
    {
      id: `a_bench_${benchPosition}`,
      actor_id: "bench",
      hlc: makeHlc(benchPosition),
      gsn: benchPosition,
      updates: [],
    },
    [
      {
        id: `${groupUpdateId}_create`,
        subject_id: refiledGroup,
        model: EBB_MODEL_NAME,
        method: "create",
        data: null,
        hlc: makeHlc(benchPosition),
      },
      {
        id: groupUpdateId,
        subject_id: refiledGroup,
        component: EBB_COMPONENTS.group,
        method: "replace",
        data: {
          value: { name: "Refile target" },
          update_id: groupUpdateId,
          hlc: makeHlc(benchPosition),
        },
      },
    ],
    benchPosition,
  );

  /**
   * One batch through its own dispatcher pair, so the counters are that
   * batch's alone: the dependencies a projected result declared before #1011
   * and the ones it declares now, over subscriptions holding the same pages.
   */
  const dispatch = (label: string, writes: readonly Update[]): MembershipDispatchBatch => {
    const before = createChangeDispatcher<{ readonly id: number }>({
      journal: replica,
      onChange: () => {},
    });
    const after = createChangeDispatcher<{ readonly id: number }>({
      journal: replica,
      indices: createIndexResolvers(),
      onChange: () => {},
    });
    for (let index = 0; index < subscriptions; index += 1) {
      // Before #1011: the membership component, which `compileReadComponents`
      // also turned into an observation of the `ebb` row set — the model a
      // membership change names.
      before.add(
        { id: index },
        {
          components: ["page/title", EBB_COMPONENTS.membership],
          sources: ["page", EBB_MODEL_NAME],
        },
      );
      // After #1011: the same component read without the membership breadth,
      // plus the key of the row this result holds.
      after.add(
        { id: index },
        {
          components: ["page/title"],
          sources: ["page"],
          indices: [{ index: MEMBERSHIP_INDEX, key: pageId(heldIndices[index]) }],
        },
      );
    }
    const from = replica.revision;
    benchPosition += 1;
    replica.ingest(
      {
        id: `a_membership_${label}_${benchPosition}`,
        actor_id: "bench",
        hlc: makeHlc(benchPosition),
        gsn: benchPosition,
        updates: [],
      },
      writes,
      benchPosition,
    );
    // What the resolver proved the batch moved, read the way dispatch reads it.
    const resolved = replica.changesSince(from).map((change) => membershipKeys(change));
    const beforeStats = before.stats();
    const afterStats = after.stats();
    before.close();
    after.close();
    return {
      changes: resolved.length,
      beforeTouched: beforeStats.touched,
      afterTouched: afterStats.touched,
      afterLookups: afterStats.lookups,
      resolved,
    };
  };

  benchPosition += 1;
  const unheldUpdateId = `u_bench_${benchPosition}`;
  const unrelated = dispatch("unrelated", [
    {
      id: `${unheldUpdateId}_create`,
      subject_id: unheldRow,
      model: EBB_MODEL_NAME,
      method: "create",
      data: null,
      hlc: makeHlc(benchPosition),
    },
    {
      id: unheldUpdateId,
      subject_id: unheldRow,
      component: EBB_COMPONENTS.membership,
      method: "replace",
      data: {
        value: { entity_id: unheldPage, group_id: WORKSPACE_GROUP_ID },
        update_id: unheldUpdateId,
        hlc: makeHlc(benchPosition),
      },
    },
  ]);

  benchPosition += 1;
  const refileUpdateId = `u_bench_${benchPosition}`;
  const refile = dispatch("refile", [
    {
      id: refileUpdateId,
      subject_id: membershipRowId(refiledIndex),
      component: EBB_COMPONENTS.membership,
      method: "replace",
      data: {
        value: { entity_id: refiledPage, group_id: refiledGroup },
        update_id: refileUpdateId,
        hlc: makeHlc(benchPosition),
      },
    },
  ]);

  const cases = [
    { label: "an unrelated membership write", batch: unrelated, touched: 0, entity: unheldPage },
    { label: "a refile", batch: refile, touched: 1, entity: refiledPage },
  ] as const;
  for (const { label, batch, touched, entity } of cases) {
    if (batch.beforeTouched !== subscriptions) {
      throw new Error(
        `membership dispatch, ${label}: ${batch.beforeTouched} of ${subscriptions} subscriptions touched before #1011`,
      );
    }
    if (batch.afterTouched !== touched) {
      throw new Error(
        `membership dispatch, ${label}: ${batch.afterTouched} subscriptions touched after #1011, expected ${touched}`,
      );
    }
    // A resolver that answered `null` falls back to every reader, and one that
    // answered nothing leaves the touched count at zero for the wrong reason.
    const [named] = batch.resolved;
    if (
      batch.resolved.length !== 1 ||
      named === null ||
      named === undefined ||
      named.length !== 1 ||
      named[0] !== entity
    ) {
      throw new Error(
        `membership dispatch, ${label}: the resolver named ${JSON.stringify(
          batch.resolved,
        )}, expected ["${entity}"]`,
      );
    }
  }

  return { subscriptions, unrelated, refile };
};

const membershipDispatch = measureMembershipDispatch();

// ---------------------------------------------------------------------------
// 8. Memory by category (#966)
// ---------------------------------------------------------------------------

/** Unconfirmed writes the overlay scenario holds: one title edit per page. */
const BYTES_OPTIMISTIC_ACTIONS = 100;

interface MemoryCategories {
  /** The loaded replica, before any write. */
  readonly loaded: { readonly rows: number; readonly values: number; readonly index: number };
  /** The journal at its retained capacity, after the ingest and overlay batches. */
  readonly journal: number;
  readonly journalChanges: number;
  /** Overlay writes, their composed views, and orphans after the optimistic batch. */
  readonly unconfirmedWrites: number;
  readonly unconfirmedActions: number;
  /** A released rows result, still inside its residency period. */
  readonly inactiveResults: number;
  readonly inactiveEntries: number;
  readonly inactiveRows: number;
  /** The row-list `ReplicaRecord` `toRecord()` writes. */
  readonly snapshot: number;
  /**
   * What the snapshot's bytes are, so the figure explains itself instead of
   * being read as a regression. The old record rebuilt each of these on load
   * and so did not write them; the row list states them.
   */
  readonly snapshotParts: {
    readonly entryFields: number;
    readonly edges: number;
    readonly components: number;
    readonly versions: number;
    readonly membership: number;
    readonly bodyEntries: number;
    readonly bodyEntriesCount: number;
    /** The same rows written in the pre-#977 shape: `entities` + `componentVersions`. */
    readonly previousShape: number;
    /** The old shape's record-level `componentVersions`, which per-entry stamps replace. */
    readonly previousVersions: number;
  };
}

/**
 * The replica's account covers the state it owns; an inactive result and the
 * snapshot it can write belong to the client around it, so they are measured
 * here. One scratch replica keeps all seven figures on the same loaded
 * workspace and leaves the timed replica untouched.
 */
const measureMemoryCategories = (): MemoryCategories => {
  const scratch = createReplica(loadOptions);
  scratch.load(workspace.record);

  const founded = scratch.bytes();
  const loaded = { rows: founded.rows, values: founded.values, index: founded.index };
  if (founded.journal !== 0 || founded.unconfirmedWrites !== 0) {
    throw new Error("memory categories: a loaded replica already retained writes");
  }
  const snapshot = jsonBytes(scratch.toRecord());
  const record = scratch.toRecord();
  const partOf = (pick: (entry: (typeof record.entries)[number]) => unknown): number =>
    record.entries.reduce((sum, entry) => sum + jsonBytes(pick(entry)), 0);
  const snapshotParts = {
    entryFields: partOf((entry) => entry.fields),
    edges: partOf((entry) => entry.edges),
    components: partOf((entry) => entry.components),
    versions: partOf((entry) => entry.versions),
    membership: partOf((entry) => entry.membership),
    bodyEntries: jsonBytes(record.entries.filter((entry) => entry.model === BODY_TYPE)),
    bodyEntriesCount: record.entries.filter((entry) => entry.model === BODY_TYPE).length,
    // The pre-#977 record was the same rows with their values and a separate
    // version map, so this is the number the 9.1 MB figure was taken from.
    previousShape:
      jsonBytes(
        record.entries.map((entry) => ({
          id: entry.id,
          model: entry.model,
          data: { fields: entry.fields },
          exists: entry.exists,
          created_hlc: entry.createdHlc,
          updated_hlc: entry.updatedHlc,
          deleted_hlc: entry.deletedHlc,
          last_gsn: entry.lastGsn,
        })),
      ) + jsonBytes(Object.fromEntries(record.entries.map((entry) => [entry.id, entry.versions]))),
    previousVersions: jsonBytes(
      Object.fromEntries(record.entries.map((entry) => [entry.id, entry.versions])),
    ),
  };

  // Fill the default journal window with real changes: one title edit per
  // Action. This is what makes the journal category non-zero.
  let position = 0;
  for (let index = 0; index < DEFAULT_JOURNAL_CAPACITY; index += 1) {
    position += 1;
    const id = pageId(index % Math.max(1, config.n));
    scratch.ingest(
      {
        id: `a_memory_${position}`,
        actor_id: "bench",
        hlc: makeHlc(position),
        gsn: position,
        updates: [],
      },
      [
        {
          id: `u_memory_${position}`,
          subject_id: id,
          component: "page/title",
          method: "replace",
          data: {
            value: `Memory ${position}`,
            update_id: `u_memory_${position}`,
            hlc: makeHlc(position),
          },
        },
      ],
      position,
    );
  }
  const afterIngests = scratch.bytes();
  if (afterIngests.journal === 0) {
    throw new Error("memory categories: the journal retained nothing");
  }

  // One unconfirmed write per page; each also caches a composed view.
  for (let index = 0; index < BYTES_OPTIMISTIC_ACTIONS; index += 1) {
    position += 1;
    scratch.optimistic({
      id: `a_local_${position}`,
      actor_id: "bench",
      hlc: makeHlc(position),
      gsn: position,
      updates: [
        {
          id: `u_local_${position}`,
          subject_id: pageId(index % Math.max(1, config.n)),
          component: "page/title",
          method: "replace",
          data: {
            value: `Local ${position}`,
            update_id: `u_local_${position}`,
            hlc: makeHlc(position),
          },
        },
      ],
    });
  }
  const afterOverlay = scratch.bytes();
  if (afterOverlay.unconfirmedWrites === 0) {
    throw new Error("memory categories: the optimistic batch retained nothing");
  }
  const journalChanges = scratch.stats().changes;
  if (journalChanges === 0 || journalChanges > DEFAULT_JOURNAL_CAPACITY) {
    throw new Error(`memory categories: ${journalChanges} journal changes retained`);
  }

  const pagePlan = planQuery(emptyQuery("page"));
  const measuredPages = scratch.stats().byModel["page"] ?? 0;
  const inactive = measureInactiveResult(scratch, emptyQuery("page"), () =>
    executePlan(pagePlan, createReplicaExecutor(scratch)).map(pageResult),
  );
  if (inactive.entries !== 1) {
    throw new Error(`memory categories: ${inactive.entries} inactive results, expected 1`);
  }
  if (inactive.rows !== measuredPages) {
    throw new Error(
      `memory categories: the inactive result held ${inactive.rows} of ${measuredPages} rows`,
    );
  }

  return {
    loaded,
    // The optimistic batch trims the oldest journal entries, so the reported
    // window is the final state's, not the pre-overlay one.
    journal: afterOverlay.journal,
    journalChanges,
    unconfirmedWrites: afterOverlay.unconfirmedWrites,
    unconfirmedActions: BYTES_OPTIMISTIC_ACTIONS,
    inactiveResults: inactive.bytes,
    inactiveEntries: inactive.entries,
    inactiveRows: inactive.rows,
    snapshot,
    snapshotParts,
  };
};

log("measuring memory by category");
const memory = measureMemoryCategories();
const loadedBytes = memory.loaded.rows + memory.loaded.values + memory.loaded.index;
const steadyBytes =
  loadedBytes + memory.journal + memory.unconfirmedWrites + memory.inactiveResults;
// `rows` is an entry's envelope and `values` is its `fields`, so a loaded record
// — which holds no value cache and no store-owned value — accounts for exactly
// what its row list carries. The entry's `components`, `versions`, `edges` and
// `membership` are derived index, counted in the index category instead.
const envelopeJson = (entry: RowEntry): number =>
  jsonBytes({
    id: entry.id,
    model: entry.model,
    exists: entry.exists,
    created_hlc: entry.createdHlc,
    updated_hlc: entry.updatedHlc,
    deleted_hlc: entry.deletedHlc,
    last_gsn: entry.lastGsn,
  });
const expectedRows = workspace.record.entries.reduce((sum, entry) => sum + envelopeJson(entry), 0);
const expectedValues = workspace.record.entries.reduce(
  (sum, entry) => sum + jsonBytes(entry.fields),
  0,
);
if (memory.loaded.rows !== expectedRows) {
  throw new Error(
    `memory categories: row envelopes are ${memory.loaded.rows} bytes, expected ${expectedRows}`,
  );
}
if (memory.loaded.values !== expectedValues) {
  throw new Error(
    `memory categories: entry fields are ${memory.loaded.values} bytes, expected ${expectedValues}`,
  );
}

// ---------------------------------------------------------------------------
// 9. Plan runs per projection (#962)
// ---------------------------------------------------------------------------

/**
 * The chain's schema: exactly the three values a fixture page carries, so a
 * whole-model read projects them and acquires only what the replica lacks.
 */
const projectionModel = defineModel("page", {
  title: e.string(),
  icon: e.string(),
  updated_at: e.number(),
});
const projectionRegistry = new ModelRegistry();
seedRegistry(projectionRegistry, { page: projectionModel }, undefined);

/**
 * The fixture's rows with `page/icon` stripped from every page: every other
 * component and all `ebb/link` keys survive, so the store is the only source of
 * the one value a projection must acquire.
 */
const coldRecord = (): ReplicaRecord => ({
  ...workspace.record,
  entries: workspace.record.entries.map((entry) => {
    if (entry.model !== "page") return entry;
    const { icon: _icon, ...fields } = entry.fields;
    return {
      ...entry,
      components: entry.components.filter((component) => component !== "page/icon"),
      versions: Object.fromEntries(
        Object.entries(entry.versions).filter(([component]) => component !== "page/icon"),
      ),
      fields,
    };
  }),
});

/** The chain `namespace.ts` builds, with this fixture's registry and replica. */
const projectionChain = (replica: Replica) => {
  const context: QueryContext = {
    entityName: "page",
    registry: projectionRegistry,
    replica,
    results: createQueryResults(replica, createSubscriptionRegistry(replica)),
    hydrated: () => true,
    hydrate: async () => {},
  };
  return buildReplicaQueryBuilder("page", projectionModel.shape, context);
};

interface ProjectionSample {
  /** Subscribe to settle, excluding the replica the sample reads. */
  readonly ms: number;
  readonly rows: number;
  readonly planRuns: number;
  /** `resultRowsRead`: scan rows, by-id reads, and projection reads. */
  readonly rowsRead: number;
  readonly acquired: number;
}

/**
 * Read one projection through the shipped chain: `result()`, then `subscribe()`
 * until the result is `current`. The counters are reset immediately before the
 * subscription, so they cover this read and nothing else.
 */
const sampleProjection = async (
  replica: Replica,
  counted: CountingStore,
): Promise<ProjectionSample> => {
  const store = projectionChain(replica).result();
  traversalCounter.reset();
  counted.reset();
  const start = performance.now();
  let elapsed = 0;
  let detach = (): void => {};
  await new Promise<void>((settle) => {
    detach = store.subscribe(() => {
      if (store.getSnapshot().status === "current") {
        elapsed = performance.now() - start;
        settle();
      }
    });
  });
  const snapshot = store.getSnapshot();
  detach();
  if (snapshot.status !== "current" || snapshot.data === undefined) {
    throw new Error(`cold projection: the result settled ${snapshot.status}`);
  }
  return {
    ms: elapsed,
    rows: snapshot.data.length,
    planRuns: traversalCounter.planRuns,
    rowsRead: traversalCounter.resultRowsRead,
    acquired: counted.snapshot().rows,
  };
};

/** A fresh cold replica per sample: acquisition is the read, not a warm-up. */
const coldProjectionSamples = async (): Promise<readonly ProjectionSample[]> => {
  const samples: ProjectionSample[] = [];
  for (let rep = 0; rep < PROJECTION_REPS; rep += 1) {
    const counted = createCountingStore(workspace.rows);
    const cold = createReplica({ readComponent: counted.read, residencyTtlMs: 0 });
    cold.load(coldRecord());
    samples.push(await sampleProjection(cold, counted));
  }
  return samples;
};

/** The same shape over a replica that holds every projected component. */
const residentProjectionSamples = async (): Promise<readonly ProjectionSample[]> => {
  const samples: ProjectionSample[] = [];
  for (let rep = 0; rep < PROJECTION_REPS; rep += 1) {
    const counted = createCountingStore(workspace.rows);
    const resident = createReplica({ readComponent: counted.read, residencyTtlMs: 0 });
    resident.load(workspace.record);
    samples.push(await sampleProjection(resident, counted));
  }
  return samples;
};

log("measuring plan runs per projection");
const coldProjections = await coldProjectionSamples();
const residentProjections = await residentProjectionSamples();
for (const sample of [...coldProjections, ...residentProjections]) {
  if (sample.rows !== workspace.counts.pages) {
    throw new Error(`cold projection: projected ${sample.rows} of ${workspace.counts.pages} rows`);
  }
  // The narrowed page is acquisition's input, so one read plans it once.
  if (sample.planRuns !== 1) {
    throw new Error(`projection: ${sample.planRuns} plan runs, expected 1`);
  }
}
for (const sample of coldProjections) {
  // The narrowed page acquires what it lacks; a store read proves this read
  // took the acquire-then-project path rather than settling synchronously.
  if (sample.acquired !== workspace.counts.pages) {
    throw new Error(
      `cold projection: acquired ${sample.acquired} of ${workspace.counts.pages} rows`,
    );
  }
}
for (const sample of residentProjections) {
  if (sample.acquired !== 0) {
    throw new Error(`resident projection: acquired ${sample.acquired} store rows`);
  }
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

const out: string[] = [];
const push = (...lines: string[]): void => {
  out.push(...lines);
};

const cpu = cpus()[0]?.model ?? "unknown";

push(
  `# Replica read model — ${grouped(config.n)} documents`,
  "",
  "`pnpm client:benchmark` — the shipped `@ebbjs/storage/replica` loaded directly from one",
  "in-memory `ReplicaRecord` (`replica.load(record)`), never seeded through the memory",
  "adapter's O(n²) `set`. Workspace shape mirrors the epic #495 spike.",
  "",
  "| knob | value |",
  "| --- | --- |",
  `| documents (\`N\`) | ${grouped(config.n)} |`,
  `| sampled ids (\`SAMPLE\`) | ${grouped(config.sample)} |`,
  `| branch (\`BRANCH\`) | ${grouped(config.branch)} |`,
  `| references per page (\`REFS_PER_PAGE\`) | ${grouped(config.refsPerPage)} |`,
  `| body blocks (\`BODY_BLOCKS\`) | ${grouped(config.bodyBlocks)} |`,
  `| body chars (\`BODY_CHARS\`) | ${grouped(config.bodyChars)} |`,
  `| node | ${process.version} (${platform()} ${arch()}, ${release()}) |`,
  `| cpu | ${cpu} |`,
  `| heap account | ${heapGc === undefined ? "unavailable (no `--expose-gc`), JSON footprint only" : `\`--expose-gc\`, median of ${HEAP_REPS} reps`} |`,
  "",
);

// 1. Footprint
const footprintRows: readonly (readonly [string, number, number])[] = [
  [
    "`page` entries (envelope, title, icon, updated_at, `ebb/link`)",
    workspace.counts.pages,
    pageJson,
  ],
  [
    "`ebb/membership` + `ebb/group` entries",
    workspace.counts.memberships + workspace.counts.groups,
    groupJson,
  ],
  ["**resident metadata subtotal**", workspace.counts.residentRows, metadataJson],
  [
    `\`${BODY_TYPE}\` bodies if held whole (representative row × ${grouped(config.n)})`,
    config.n,
    bodyJson,
  ],
  ["**full workspace (hypothetical)**", workspace.counts.residentRows + config.n, workspaceJson],
];

push("## 1. Resident metadata footprint", "", "### JSON bytes (uncompressed)", "");
push(
  "| bucket | rows | JSON bytes | size | % of workspace |",
  "| --- | ---: | ---: | ---: | ---: |",
);
for (const [label, rows, size] of footprintRows) {
  push(
    `| ${label} | ${grouped(rows)} | ${bytes(size)} | ${mb(size)} | ${pct(size, workspaceJson)} |`,
  );
}
push(
  "",
  `One representative body row is ${kb(workspace.bodyBytes)}; the store materializes ${grouped(
    workspace.counts.bodyRows,
  )} of them, not all ${grouped(config.n)}.`,
  "The record is a row list (#977): each of its body entries names `page_content/content` and",
  `carries no value, so loading it retains ${grouped(recordBodies.rows)} body rows in`,
  `\`stats().byModel[\`${BODY_TYPE}\`]\` and ${grouped(recordBodies.valueBytes)} bytes of body JSON (section 1c).`,
  "A synced map body is applied by a live `ingest` and enters grace with no hold. After the",
  `grace period **${grouped(appliedBodies.residentValues)} applied body values stay resident`,
  `(${mb(appliedBodies.valueBytes)} of body JSON; ${grouped(appliedBodies.preGrace.residentValues)}`,
  `values, ${mb(appliedBodies.preGrace.valueBytes)} before grace)** — the row stays and the value`,
  "leaves (#972 closes the #957 gap). #957 measured 500 bodies × 64 KiB ≈ 63.4 MiB retained with",
  "every subscription ended before this fix.",
  "The totals run ~14% above the #495 spike's 15.1 MB for the same 50,000 rows because every",
  "field here carries a per-field `update_id` of realistic length (`u_page_1234_title`, ~20–22",
  "chars, close to a 21-char nanoid) where the spike used short `u_${n}` placeholders, so the",
  "entry bytes are not a like-for-like comparison with the spike.",
  "",
);

// Per-component attribution of the resident bytes: a row's value bytes are
// readable per component rather than only per row.
const componentBytes = new Map<string, { rows: number; bytes: number }>();
for (const entry of residentEntries) {
  for (const [field, value] of Object.entries(entry.fields)) {
    const component = fieldComponent(entry.model, field);
    const bucket = componentBytes.get(component) ?? { rows: 0, bytes: 0 };
    bucket.rows += 1;
    bucket.bytes += jsonBytes(value);
    componentBytes.set(component, bucket);
  }
}
const componentRows = [...componentBytes.entries()].sort(([, a], [, b]) => b.bytes - a.bytes);
const componentSubtotal = componentRows.reduce((sum, [, bucket]) => sum + bucket.bytes, 0);

push("### Resident bytes by component", "");
push(
  "Every resident component, attributed by its value bytes. This is the",
  "residency view: the row-level buckets above are models, these are the units the replica keeps",
  "or leaves to the store. A map-shaped component a row names without a value has no row here —",
  `\`${BODY_TYPE}/content\`, for one, is named by every body entry and costs no bytes.`,
  "",
  "| component | rows carrying | JSON bytes | size | % of resident components |",
  "| --- | ---: | ---: | ---: | ---: |",
);
for (const [component, bucket] of componentRows) {
  push(
    `| \`${component}\` | ${grouped(bucket.rows)} | ${bytes(bucket.bytes)} | ${mb(bucket.bytes)} | ${pct(bucket.bytes, componentSubtotal)} |`,
  );
}
push(
  `| **resident components subtotal** | — | ${bytes(componentSubtotal)} | ${mb(componentSubtotal)} | 100.0% |`,
  "",
);

push("### Heap bytes the replica retains (V8)", "");
push(
  "Each rep runs in one measurement window, sampling `heapUsed` after two forced GCs at every",
  "step: a fresh fixture record is built and loaded into a probe inside a helper frame, so the",
  "fixture objects are gone and the account owns the entry objects the replica retains and the",
  "index built over them. The index is then dropped while the retained entries stay, and one",
  "`Map<id, entry>` is built over those entries (the reference cost of a base map) — so",
  "**adjacency indices + model index = replica structures − base map** and **resident metadata",
  "total = resident entries + replica structures**, with the base map kept as the subtraction",
  "baseline and not added to the total. Retained entries and the reference map stay pinned, so a",
  "later forced GC cannot reclaim an earlier rep's account.",
  "",
);
if (heapAccounts === null) {
  push(
    "Not measured: `gc` was unavailable, so this run reports the row-level JSON numbers only.",
    "",
  );
} else {
  const rowsAccount = heapAccounts.rows;
  const baseMapAccount = heapAccounts.baseMap;
  const replicaAccount = heapAccounts.replica;
  const indicesAccount = heapAccounts.indices;
  const totals = heapAccounts.total;
  const fullWorkspaceShare = pct(median(totals), workspaceJson);
  const indicesShare = pct(median(indicesAccount), median(totals));
  const baseMapShare = pct(median(baseMapAccount), median(totals));
  push(
    "| account | median | min | max | reps | % of hypothetical full workspace |",
    "| --- | ---: | ---: | ---: | ---: | ---: |",
    `| resident entries (the replica's retained entry objects + its entry list) | ${mb(median(rowsAccount))} | ${mb(minOf(rowsAccount))} | ${mb(maxOf(rowsAccount))} | ${HEAP_REPS} | — |`,
    `| base map (\`Map<id, entry>\` over the same entries — reference cost, not in the total) | ${mb(median(baseMapAccount))} | ${mb(minOf(baseMapAccount))} | ${mb(maxOf(baseMapAccount))} | ${HEAP_REPS} | — |`,
    `| replica structures (its own base map + model index + both adjacency indices) | ${mb(median(replicaAccount))} | ${mb(minOf(replicaAccount))} | ${mb(maxOf(replicaAccount))} | ${HEAP_REPS} | — |`,
    `| **adjacency indices + model index (replica structures − base map)** | **${mb(median(indicesAccount))}** | ${mb(minOf(indicesAccount))} | ${mb(maxOf(indicesAccount))} | ${HEAP_REPS} | — |`,
    `| **resident metadata total (resident entries + replica structures)** | **${mb(median(totals))}** | ${mb(minOf(totals))} | ${mb(maxOf(totals))} | ${HEAP_REPS} | **${fullWorkspaceShare}** |`,
    "",
    `The indices are ${indicesShare} of that total; the replica's own base map is about ${baseMapShare} (the reference map above), and the retained entries are the rest.`,
    "A row's entry carries its component names, their versions, its edges and its membership",
    "alongside its fields, so the entry object graph is larger than #966's row envelope (2.2 MB of",
    "JSON, 17.4 MB of heap) by exactly the metadata the index used to hold alone; read the",
    "entries and indices lines together rather than as one having grown.",
    "The JSON entry number above and this heap total are different units and must not be added",
    "to each other: JSON bytes are the serialized row list, heap bytes are what V8 retains for the",
    "entries plus the indices built over them.",
    "",
  );
}

// 1c. Bodies: a row in the record, a value in memory
push(
  "### Bodies: a row in the record, a value only while held or applied (#977, #972)",
  "",
  "Two different claims, measured separately because they answer different questions.",
  "",
  "| case | body rows held | body values resident | body value JSON | replica JSON (rows + values + index) |",
  "| --- | ---: | ---: | ---: | ---: |",
  `| body rows in the record, \`load\`ed | ${grouped(recordBodies.rows)} | ${grouped(recordBodies.residentValues)} | ${bytes(recordBodies.valueBytes)} | ${mb(recordBodies.replicaBytes.total)} (rows ${kb(recordBodies.replicaBytes.rows)}, values ${kb(recordBodies.replicaBytes.values)}, index ${mb(recordBodies.replicaBytes.index)}) |`,
  `| body rows applied by a live \`ingest\`, after grace | ${grouped(appliedBodies.rows)} | ${grouped(appliedBodies.residentValues)} | ${mb(appliedBodies.valueBytes)} | ${mb(appliedBodies.replicaBytes.total)} (rows ${kb(appliedBodies.replicaBytes.rows)}, values ${mb(appliedBodies.replicaBytes.values)}, index ${kb(appliedBodies.replicaBytes.index)}) |`,
  "",
  `**${grouped(recordBodies.rows)} body rows in the record, ${grouped(recordBodies.residentValues)} body values resident, ${grouped(recordBodies.valueBytes)} bytes of body JSON.**`,
  "That is the row list working: the entry names `page_content/content`, the row is findable in",
  "`stats().byModel`, and the value is the row store's until a read installs it (section 5). The",
  `record's ${grouped(recordBodies.rows)} body entries cost ${kb(jsonBytes(bodyEntries()))} of JSON — about ${bytes(
    jsonBytes(bodyEntries()) / Math.max(1, recordBodies.rows),
  )} each, an envelope and a component name with no value — so all ${grouped(
    config.n,
  )} would cost ~${mb((jsonBytes(bodyEntries()) / Math.max(1, recordBodies.rows)) * config.n)} against the ${mb(
    bodyJson,
  )} below if every body were held whole.`,
  "",
  `**After its grace period, an applied map body leaves: ${mb(appliedBodies.valueBytes)} of body JSON remains (was ${mb(appliedBodies.preGrace.valueBytes)} before grace).**`,
  "A map-shaped value follows holds and grace whether a read installed it or an Action applied it,",
  "and the row stays while its value leaves (#972, #957). The values were never in the snapshot",
  "under either shape — under the old one because the fixture left the body rows out, under this",
  "one because the entry carries no value and the applied value has expired.",
  "",
);

// 2. Traversal
const degreeCell = (sample: LatencySample): string =>
  sample.degrees.length === 0
    ? "n/a"
    : `${fixed(median(sample.degrees), 1)} (${grouped(minOf(sample.degrees))}–${grouped(
        maxOf(sample.degrees),
      )})`;

const counterCells = (sample: LatencySample): string => {
  const c: CounterSnapshot = sample.counters;
  return `${fixed(c.storeReads, 1)} | ${fixed(c.storeRows, 1)} | ${fixed(c.indexRows, 2)} | ${fixed(
    c.rowsExamined,
    2,
  )}`;
};

const readRows = (
  cases: readonly ReadCase[],
  samples: readonly LatencySample[],
): readonly string[] =>
  cases.map((readCase, i) => {
    const sample = samples[i];
    if (sample === undefined) throw new Error(`no sample for ${readCase.label}`);
    return `| ${readCase.label} | ${usPerCall(sample.medianMs)} | ${degreeCell(sample)} | ${counterCells(
      sample,
    )} |`;
  });

push(
  "## 2. Traversal cost",
  "",
  `Median per call over ${LATENCY_BATCHES} timed batches of ${grouped(
    TRAVERSAL_CALLS_PER_BATCH,
  )} calls each, ids spread evenly over \`page_0\`…\`page_${grouped(
    config.n - 1,
  )}\` so leaves, interior pages, and the root are all sampled. "Store reads" is \`get\``,
  'calls on the wrapped store; "rows examined" is the shipped `traversalCounter`.',
  "",
  "### Shipped accessors, rows read from the resident replica",
  "",
  "`reverse` / `forwardOne` / `forwardMany` / `membershipGroups` from",
  "`packages/client/src/sync/relationship.ts`, with the `replicaAdjacency`-shaped async",
  "reader `namespace.ts` wires (`replica.relationships` for both the source row's link",
  "component and the reverse index, `.membershipLinks`) and `replica.get` as the by-id",
  "row read.",
  "",
  "| read | µs/call (median) | degree median (min–max) | store reads/call | store rows/call | index rows/call | rows examined/call |",
  "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
  ...readRows(accessorCases, accessorSamples),
  "",
  "The replica's index read is a fraction of a microsecond (next table). The accessor rows",
  "cost 7–11 µs at degree 0–2 because they run the shipped wrapper: an async adjacency",
  "read, `executePlan`, and the TypeBox projection plus an id-ordered sort. `forwardOne`",
  "skips the query builder, which is why it lands next to the direct read. Rows examined",
  "stay at the row's degree either way.",
  "",
  "### Direct replica index reads",
  "",
  "| read | µs/call (median) | degree median (min–max) | store reads/call | store rows/call | index rows/call | rows examined/call |",
  "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
  ...readRows(directCases, directSamples),
  "",
  "### Same accessors, by-id rows read from the store (how `namespace.ts` wires `readLocalEntity` today)",
  "",
  "The adjacency already comes from the replica here; only the source/target row loads still",
  'round-trip through the store. This is the delta between "indices are resident" and',
  '"rows are resident".',
  "",
  "| read | µs/call (median) | degree median (min–max) | store reads/call | store rows/call | index rows/call | rows examined/call |",
  "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
  ...readRows(storageCases, storageSamples),
  "",
);

// 3. Search
push(
  "## 3. Search over resident pages",
  "",
  "No search surface ships yet. The substring scan is the shape a search would ride on today",
  '(`replica.iterate("page")` plus a title filter), not a shipped feature. The two',
  "`executePlan` rows are the shipped query path with a filter and as a whole-type scan; the",
  "whole-type scan also orders by id, which is an O(n log n) `localeCompare` sort.",
  "",
  `Each visits all ${grouped(pageRowsHeld)} resident \`page\` rows. Median per call over ${LATENCY_BATCHES} batches of ${SEARCH_CALLS_PER_BATCH} calls.`,
  "",
  "| path | µs/call (median) | rows visited/call | rows matched (median) | store reads/call |",
  "| --- | ---: | ---: | ---: | ---: |",
  ...searchCases.map((searchCase, i) => {
    const sample = searchSamples[i];
    if (sample === undefined) throw new Error(`no sample for ${searchCase.label}`);
    return `| ${searchCase.label} | ${usPerCall(sample.medianMs)} | ${grouped(
      pageRowsHeld,
    )} | ${grouped(median(sample.degrees))} | ${fixed(sample.counters.storeReads, 1)} |`;
  }),
  "",
);

// 4. Projection build
push(
  "## 4. One-pass projection build",
  "",
  "| step | median | min | max | reps |",
  "| --- | ---: | ---: | ---: | ---: |",
  `| fixture row generation (one-time, excluded from the build) | ${ms(generateMs)} | — | — | 1 |`,
  `| record assembly (copy of ${grouped(workspace.record.entries.length)} entry references) | ${usPerCall(median(assemblySamples))} | ${usPerCall(minOf(assemblySamples))} | ${usPerCall(maxOf(assemblySamples))} | ${LOAD_REPS} |`,
  `| \`replica.load(record)\` — first load in this process | **${ms(firstLoadMs)}** | — | — | 1 |`,
  `| \`replica.load(record)\` — repeat loads (each also drops the previous base) | ${ms(loadMedian)} | ${ms(minOf(loadSamples))} | ${ms(maxOf(loadSamples))} | ${LOAD_REPS} |`,
  "",
  `Rows in the loaded row list: ${grouped(stats.entities)} (${Object.entries(stats.byModel)
    .map(([type, count]) => `\`${type}\` ${grouped(count)}`)
    .join(", ")}).`,
  `Adjacency keys built (derived from the same entries): ${grouped(indexShape.reverseKeys)} reverse, ${grouped(
    indexShape.forwardKeys,
  )} forward, over ${grouped(indexShape.reverseRows)} + ${grouped(indexShape.forwardRows)} index rows.`,
  `The spike's projection build was **${fixed(SPIKE_PROJECTION_BUILD_MS, 1)} ms**; this is the shipped replica's \`load\` on a`,
  `different machine, so the two are not like-for-like. \`load\` is ~${fixed(
    loadMedian / SPIKE_PROJECTION_BUILD_MS,
    1,
  )}× that`,
  "narrower projection because it derives both adjacency directions for `relationship`",
  "and `membership` rows into plain objects, plus the model index. Measured:",
  `${usPerCall(loadMedian / Math.max(1, stats.entities))} per row entry and ${fixed(
    (loadMedian / Math.max(1, indexShape.reverseRows + indexShape.forwardRows)) * 1000,
    3,
  )} µs per index entry — the repeat-load median divided by the`,
  `${grouped(stats.entities)} row entries and by the ${grouped(
    indexShape.reverseRows + indexShape.forwardRows,
  )} reverse+forward index rows above.`,
  "The build is a measurement, not a gate.",
  "",
);

// 5. Held bodies
push(
  "## 5. Held bodies",
  "",
  `\`${BODY_TYPE}\` is the store-backed type: the record carries the row and names`,
  "`page_content/content` without a value, so `replica.read(id, components)` reads that value",
  "through the store under a hold (`residencyTtlMs: 0` here, so a read stays warm for the whole",
  "sweep). Each document below is read once, so every timed read is cold; a second read inside the",
  "grace period is what a remount costs.",
  "",
  "| measure | value |",
  "| --- | ---: |",
  `| distinct documents read | ${grouped(bodySample.length)} |`,
  `| cold read, median | ${usPerCall(readMedian)} |`,
  `| cold read, min | ${usPerCall(minOf(readSamples))} |`,
  `| cold read, max | ${usPerCall(maxOf(readSamples))} |`,
  `| body row size (JSON) | ${kb(workspace.bodyBytes)} |`,
  `| store rows read per cold read | ${grouped(coldReads)} |`,
  `| store rows read by a warm re-read | ${grouped(warmReads)} |`,
  `| store rows read per remount (mean over ${MOUNT_REMOUNTS}) | ${fixed(remountReads, 2)} |`,
  `| body values resident after the sweep | ${grouped(bodiesResident)} |`,
  `| residency keys after the sweep (held + in grace) | ${grouped(bodyResidency.held + bodyResidency.inGrace)} |`,
  `| values held by a mounted row subscription | ${grouped(mountedResidency.held)} |`,
  `| values waiting out their grace period | ${grouped(bodyResidency.inGrace)} |`,
  `| oldest grace age | ${ms(bodyResidency.oldestInGraceMs)} |`,
  "",
);

// 6. Patched result changes
const rowsPerChange = (workload: ChangeWorkload): string =>
  Number.isInteger(workload.rowsExamined)
    ? grouped(workload.rowsExamined)
    : fixed(workload.rowsExamined, 1);
/** A patch or re-read count, labelled so a row subscription does not read as a patch. */
const readCell = (workload: ChangeWorkload): string =>
  workload.perChange === "re-read"
    ? `${fixed(workload.reReads / workload.changes, 2)} re-reads`
    : fixed(workload.patches / workload.changes, 2);

const beforeRows = rowsPerChange(changeWorkloads[0]!);
push(
  "## 6. Patched result changes (#942)",
  "",
  "A rows query over the same replica, run through the shipped results view:",
  "`createQueryResults` + `createSubscriptionRegistry`: a change that can only rewrite a",
  "projected value of a resident row is patched into the retained result, and everything",
  "else re-runs the plan. The source is local only because this benchmark has no client",
  "schema to lower a builder chain through; its `execute` is the shipped `executePlan`",
  "over the shipped replica executor, and its `patch` re-reads only the named rows.",
  "",
  "**Rows examined** is `traversalCounter.resultRowsRead`, the shipped counter the replica",
  "executor records into: a re-run adds every row its plan scan materialized, a patch adds",
  "the rows it re-read by id, and a row subscription adds the one row its consumer re-reads",
  "(the read `namespace.ts` performs on a change). **Re-runs** and **patches** count the",
  'source calls the results view made for each change; the row subscription\'s "re-reads" are its',
  "consumer's one-row `get`, which is not a patch. **Result work** is the median time inside that",
  "call — the plan's scan, order, and projection for a re-run, the one-row re-projection for a",
  `patch — over ${grouped(CHANGE_ITERATIONS)} single-row edits or ${grouped(RE_RUN_ITERATIONS)} re-running changes.`,
  "The replica's own write path is excluded: it costs",
  `${usPerCall(writePathMs)} per ingested action with or without a result watching.`,
  "",
  "| change | re-runs / change | patches / change | rows examined / change | result work (median) |",
  "| --- | ---: | ---: | ---: | ---: |",
  ...changeWorkloads.map(
    (workload) =>
      `| ${workload.label} | ${fixed(workload.runs / workload.changes, 2)} | ${readCell(
        workload,
      )} | ${rowsPerChange(workload)} | ${usPerCall(workload.medianReadMs)} |`,
  ),
  "",
  `The same ${grouped(config.n)}-row result answers one projected-value edit two ways: ${beforeRows}`,
  "rows examined before #942, 1 after it. A membership change, a predicate field, an ordered",
  "result, and a row subscription all keep their one answer — re-run where the row's place can",
  "move, patch where it cannot — and the last row shows a row subscription is a one-row read,",
  "not a query: its `1.00 re-reads` is the pre-existing one-row `get`, not a new fast path.",
  "",
  "The `patches / change` of the patch rows is the results view dispatcher's rate for a source whose",
  "projection is always resident. It is not unconditional for the shipped chain: an unselected",
  "`client.<model>.query()` read expands `<model>/*` to every registered component and the",
  "patch declines a row it cannot prove holds one of them, so a projected component the row",
  "does not carry turns each projected write on that row into a re-run. `patch-rate.test.ts`",
  "measures the shipped path at 200 pages: 40/40 projected writes patch when every projected",
  "component is resident, 4/40 at 10% optional-component presence, and 0/40 when the component",
  "is absent. The rate tracks that component's presence; read the patch rows above as the best",
  "case, not the typical one.",
  "",
  "The membership workload's result grows by one row per change, so its row count is an average",
  `over ${grouped(RE_RUN_ITERATIONS)} changes, and the later rows scan the rows it added. The predicate`,
  `re-run reads the same ${grouped(config.n)}-row type but projects one matching row, so its result`,
  "work is smaller: the scan is the floor, not the projection.",
  "",
  `Splicing the patched row back into the ${grouped(config.n)}-row result adds ${usPerCall(spliceMs)}: a`,
  "patch keeps the id set and its order, so it rebuilds the result array rather than carrying a",
  "mutable one. That O(result) copy is the price of the fast path at this size, and it is still",
  `well under the read it replaces.`,
  "",
);

// 7. Change dispatch
push(
  "## 7. Change dispatch (#938)",
  "",
  "The shipped `createChangeDispatcher` over the benchmark replica, with the dependencies the",
  "registry declares: row subscriptions watching one row each, and query subscriptions reading",
  "`page/title` over the `page` row set. One Action delivers the whole batch, so the counters are",
  "per batch, not per notification. **Subscriptions touched** is the entries any work happens",
  "for; **index lookups** counts only the dependency lookups; **scan work** is the",
  "changes × subscriptions pairs a scan of every entry would have examined. Three batches follow:",
  "a mixed one, a relationship-heavy one (#961), and a membership one (#1011).",
  "",
  "| measure | value |",
  "| --- | ---: |",
  `| subscriptions indexed | ${grouped(dispatch.subscriptions)} (${grouped(dispatch.subscriptions - DISPATCH_QUERY_SUBSCRIPTIONS)} row, ${grouped(DISPATCH_QUERY_SUBSCRIPTIONS)} query) |`,
  `| changes in the batch | ${grouped(dispatch.changes)} |`,
  `| subscriptions touched / batch | ${grouped(dispatch.touched)} |`,
  `| subscriptions touched / change | ${fixed(dispatch.touched / dispatch.changes, 2)} |`,
  `| index lookups / batch | ${grouped(dispatch.lookups)} |`,
  `| scan work avoided (changes × subscriptions) | ${grouped(dispatch.scanWork)} |`,
  "",
  "A relationship-heavy batch (#961, #1005): one subscription per relation target, then one batch",
  "of link writes that each add a `parent` edge from a distinct source page to one of ten popular",
  "targets those subscriptions watch. Before #961 the predicate read declared `ebb/link`, so every",
  "link write touched every subscription. The `relation:parent/page` index keys each subscription on",
  "its own target, and the journal's edge delta names the target each write added, so the batch",
  "resolves to those ten targets plus each changed source row — which the fixture keeps outside",
  "the watched set, so the row key adds nothing.",
  "#961's resolver answered `null` for a link write and fell back to every reader here; with the",
  "movement stated on every change (ADR 0006) it answers the moved targets and needs no fallback. A",
  "read that also projects the relation keeps `ebb/link` in its dispatch set (#1005), because a join",
  "projects the source row's edges, so this batch measures the predicate read.",
  "",
  "| measure | before #961 | after #961/#1005 |",
  "| --- | ---: | ---: |",
  `| subscriptions indexed | ${grouped(relationDispatch.subscriptions)} | ${grouped(relationDispatch.subscriptions)} |`,
  `| changes in the batch | ${grouped(relationDispatch.changes)} | ${grouped(relationDispatch.changes)} |`,
  `| subscriptions touched / batch | ${grouped(relationDispatch.beforeTouched)} | ${grouped(relationDispatch.afterTouched)} |`,
  `| index lookups / batch | — | ${grouped(relationDispatch.afterLookups)} |`,
  "",
  "A membership batch (#1011, ADR 0005): one subscription per distinct projected page, then two",
  "batches measured one at a time. A projected-row result used to declare `ebb/membership`, and",
  "because an exact component read also observes its model's row set, it observed the `ebb` row",
  "set whole — so **an unrelated membership write**, a membership row arriving for an entity no",
  "subscription holds, touched every subscription, and so did **a refile**, the same `entity_id`",
  "filed into a second group. A result now declares `membership:<entityId>` for each row it",
  "holds, so the same two batches resolve to the entity each write moved: the unrelated write",
  "touches none, and the refile touches exactly the one result holding that page. This measures",
  "a projected read with no `groups` join; a `groups` join still observes `ebb`, because a group",
  "row arriving is a membership change naming that model.",
  "",
  "| measure | unrelated membership write | refile |",
  "| --- | ---: | ---: |",
  `| subscriptions indexed | ${grouped(membershipDispatch.subscriptions)} | ${grouped(membershipDispatch.subscriptions)} |`,
  `| changes in the batch | ${grouped(membershipDispatch.unrelated.changes)} | ${grouped(membershipDispatch.refile.changes)} |`,
  `| subscriptions touched / batch, before #1011 | ${grouped(membershipDispatch.unrelated.beforeTouched)} | ${grouped(membershipDispatch.refile.beforeTouched)} |`,
  `| subscriptions touched / batch, after #1011 | ${grouped(membershipDispatch.unrelated.afterTouched)} | ${grouped(membershipDispatch.refile.afterTouched)} |`,
  `| index lookups / batch, after #1011 | ${grouped(membershipDispatch.unrelated.afterLookups)} | ${grouped(membershipDispatch.refile.afterLookups)} |`,
  "",
);

// 8. Memory by category
const memoryRows: readonly (readonly [string, number, string])[] = [
  [
    "rows — row envelopes (id, model, existence, timestamps, `last_gsn`)",
    memory.loaded.rows,
    `${grouped(workspace.counts.recordRows)} loaded rows`,
  ],
  [
    "in-memory values — each entry's `fields`",
    memory.loaded.values,
    "the same rows; a body's map value is not one of them",
  ],
  [
    "index — model, component, and adjacency indices, plus version stamps",
    memory.loaded.index,
    "built by the load",
  ],
  [
    "journal — retained change entries",
    memory.journal,
    `${grouped(memory.journalChanges)} retained at the default capacity, after ${grouped(
      DEFAULT_JOURNAL_CAPACITY + BYTES_OPTIMISTIC_ACTIONS,
    )} changes`,
  ],
  [
    "unconfirmed writes — overlay, its composed views, and orphans",
    memory.unconfirmedWrites,
    `${grouped(memory.unconfirmedActions)} optimistic Actions the server has not echoed`,
  ],
  [
    "inactive results — a released result's projected rows",
    memory.inactiveResults,
    `${grouped(memory.inactiveEntries)} entry holding ${grouped(memory.inactiveRows)} projected rows`,
  ],
  [
    "snapshot — the row-list `ReplicaRecord` `toRecord()` writes",
    memory.snapshot,
    "the loaded row list: one entry per row, versions included, no values",
  ],
];

push(
  "## 8. Memory by category (#966)",
  "",
  "The replica's account covers what it owns; an inactive query result and the snapshot it can",
  "write belong to the client around it, so all seven are measured here. UTF-8 bytes of JSON,",
  "one throwaway replica loaded from the fixture's record, so every figure describes the same",
  "workspace. This is a category account, not a heap measurement (section 1b is the heap",
  "account): the units compare with section 1a's entry JSON and with each other, not with the V8",
  "total.",
  "",
  "| category | bytes | size | measured on |",
  "| --- | ---: | ---: | --- |",
  ...memoryRows.map(
    ([label, value, scope]) => `| ${label} | ${bytes(value)} | ${mb(value)} | ${scope} |`,
  ),
  "",
  "| total | bytes | size |",
  "| --- | ---: | ---: |",
  `| **loaded replica** (rows + in-memory values + index) | **${bytes(loadedBytes)}** | **${mb(loadedBytes)}** |`,
  `| **steady state** (loaded replica + journal + unconfirmed writes + inactive result) | **${bytes(steadyBytes)}** | **${mb(steadyBytes)}** |`,
  `| snapshot written on top (not resident unless persisting) | ${bytes(memory.snapshot)} | ${mb(memory.snapshot)} |`,
  "",
  "`rows + values` partitions a loaded entry: `rows` is the envelope, `values` is the entry's",
  "`fields`. A loaded record holds no value cache, so the two together are exactly what the row",
  "list carries, and the harness asserts both halves against the record. An entry's `components`,",
  "`versions`, `edges` and `membership` are derived index — the model, component, and adjacency",
  "maps and the version stamps — which section 1b sees as heap bytes on top of its base map. The",
  "index account counts one pooled copy of each id and component name, numeric keys for the",
  "maps and edge relations, and compact version stamps (#989). The",
  "journal is one array at its default capacity; the overlay holds the composed view of every row",
  "an optimistic write touched, which is the cost the unconfirmed-writes line adds to the base.",
  "The snapshot is the row list written out for persistence (#977): one entry per row, and no",
  "values beyond the ones an entry's `fields` already holds. It is the one line that must not be",
  "added to a resident total. It is larger than #966's 9.1 MB full-row record, and the difference",
  "is not the row list's price — it is what the old record left out and rebuilt on load, less",
  "the record-level version map the row list folds into its entries. The row list adds component",
  `names ${mb(memory.snapshotParts.components)}, edges ${mb(memory.snapshotParts.edges)} and`,
  `membership pairs ${mb(memory.snapshotParts.membership)}, and replaces the old`,
  `${mb(memory.snapshotParts.previousVersions)} version map with per-entry stamps at`,
  `${mb(memory.snapshotParts.versions)}.`,
  "The old record wrote the rows and a separate `componentVersions` map and rebuilt the component,",
  "edge and membership indices from those rows on every load; the row list states them, which is",
  "what makes it the feed's unit (ADR 0004) and what lets a load skip the derivation.",
  `Written in the pre-#977 shape the same rows cost ${mb(memory.snapshotParts.previousShape)}, so the`,
  `added bytes are the stated derived facts net of the folded version map, not values.`,
  "What the row list buys is the row that is *not* in it: a body value is a map-shaped component,",
  `so the ${grouped(memory.snapshotParts.bodyEntriesCount)} body entries cost ${bytes(
    memory.snapshotParts.bodyEntries,
  )} in total against 31.4 KB each if held whole, and #966's record`,
  "omitted those rows entirely and so could not restore them. The figure would only fall below",
  "9.1 MB on a workspace whose bytes are mostly removable values, which this metadata-heavy",
  "fixture is not.",
  "",
);

// 9. Plan runs per projection
const projectionCell = (samples: readonly ProjectionSample[]): string => {
  const value = (pick: (sample: ProjectionSample) => number): string =>
    grouped(median(samples.map(pick)));
  return `${value((sample) => sample.planRuns)} | ${value((sample) => sample.rowsRead)} | ${value(
    (sample) => sample.rows,
  )} | ${value((sample) => sample.acquired)} | ${ms(median(samples.map((sample) => sample.ms)))}`;
};

push(
  "## 9. Plan runs per projection (#962)",
  "",
  'One read through the shipped chain: `buildReplicaQueryBuilder("page", …)` over the',
  "fixture's `page` shape (`title`, `icon`, `updated_at`), read with `result()` and",
  '`subscribe()` and settled at `status === "current"`, the way `namespace.ts` mounts a',
  "projection. **Cold** is a replica loaded from the fixture's record with `page/icon` removed",
  "from every page row — every other component and all `ebb/link` keys kept — so the projection",
  "must acquire that one value; its `readComponent` is a counted store holding the full rows. A",
  "fresh cold replica per sample keeps the acquisition in the timed read, not in a warm-up.",
  "",
  "**Plan runs** is `traversalCounter.planRuns`: one `executePlan` execution. A cold page",
  "narrows once and hands those rows to acquisition, so it reports 1; before #962 the same page",
  "was planned twice, **2**. A resident page projects synchronously from the narrowing run, so",
  "it also reports 1. **Rows examined** is `traversalCounter.resultRowsRead`, the shipped",
  "propagation counter: it includes the projection's own by-id reads, not just the plan's scan,",
  "and it does not see acquisition (the replica acquires through its store, not through the",
  "executor). **Rows acquired** is the store rows those reads installed. Wall time is the",
  `median of ${PROJECTION_REPS} samples from \`subscribe()\` to settle; the replica's build is`,
  "outside the timer, but the results view is not: it is the mounted first read, so it also",
  "pays the entry's claims (one per projected component per row), which a plan-only read does",
  "not.",
  "",
  "| projection | plan runs | rows examined (incl. projection) | rows projected | rows acquired | median wall time |",
  "| --- | ---: | ---: | ---: | ---: | ---: |",
  `| cold (\`page/icon\` only in the store) | ${projectionCell(coldProjections)} |`,
  `| resident (same shape, all components held) | ${projectionCell(residentProjections)} |`,
  "",
);

push(
  "---",
  "",
  `_Harness runtime: ${fixed((performance.now() - harnessStart) / 1000, 1)} s from module start ` +
    `(fixture generation, ${HEAP_REPS} heap reps, ${LOAD_REPS} build reps, ${LATENCY_BATCHES} batches ` +
    `per timed read, one store-backed body sweep, ${changeWorkloads.length} change workloads, ` +
    `one memory-category replica, ${PROJECTION_REPS * 2} projection reads)._`,
  "",
);

process.stdout.write(out.join("\n"));
