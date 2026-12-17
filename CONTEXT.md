# ebb

A local-first backend framework. Each client keeps a **replica** of the data it
is subscribed to, materialized locally so reads are immediate and work offline,
and converges with the server and other clients by merging actions.

## Language

### Replication

**Replica**:
A client's local copy of the groups it is subscribed to. It owns the action log
(the history) and the materialized entities (the current state).
_Avoid_: read model, store, cache, local database

**Local view**:
The row a local check reads: the replica's composed row — the committed base
plus any optimistic overlay, with carried components materialized through the
store seam. It covers the rows the replica holds and no others, so an evicted
or out-of-scope id is absent rather than fetched. A read that must still answer
for those adds the committed store as a fallback, and is named for it.
_Avoid_: mirror, shim, cache

**Action**:
A batch of Updates submitted as one unit; the unit of sync, permission, and
delivery.
_Avoid_: mutation, change set, transaction

**Update**:
One write: to one component of one entity (`merge`, `replace`, `drop`), or to
the row itself (`create`, `delete`). Every Update carries an update id.
_Avoid_: change, event, op

**Create**:
The row-scoped Update that brings a row into existence: it names the row's
model and its creation time and no component, so a row with nothing attached
is a legal row. Idempotent — a create for a row the replica already has, live
or tombstoned, changes nothing.
_Avoid_: insert, put, new

**Action log**:
The replica's append-only history of Actions.
_Avoid_: journal, change feed, write-ahead log

**Materialize**:
Derive an entity's current row from the Action log under the merge rule.
_Avoid_: hydrate, project, build, denormalize

**Revision**:
The replica's monotonic counter, advanced only when materialization changes
observable state. A _Subscription revision_ and a _Dispatch revision_ are
positions in it, not a group's log position.
_Avoid_: version, watermark, snapshot version, cursor

**Cursor**:
The per-group position in the Action stream the replica has caught up to. A
group cursor is a log position, never a Revision and never a subscription's
processed position.
_Avoid_: offset, checkpoint, subscription cursor

**Backfill**:
Fetch entities a replica is missing, e.g. after joining a group.
_Avoid_: sync, catch-up, hydrate

**Catch-up**:
Resume the Action stream from the replica's cursor after being offline.
_Avoid_: backfill, sync

**Outbox**:
The replica's local Actions not yet accepted by the server.
_Avoid_: queue, pending writes

**Conflict**:
Two Updates to a field that the merge rule cannot order without losing one.
_Avoid_: collision, clash

### One writer per store

**Local store**:
The durable state one app keeps on one machine — its entity store, action log,
cursors and outbox — shared by every instance of that app on that machine: every
tab of one origin pointed at the same server and app. One instance writes it and
the others read through it (ADR 0003). Not the `_Avoid_` sense of _store_ on
_Replica_: a replica is one instance's in-memory copy of the groups it is
subscribed to, while the local store outlives the instance and is what the
instances share.
_Avoid_: database, IndexedDB, per-tab store, cache

**Writer**:
The one instance allowed to write a local store: it owns the live stream,
applies inbound Actions, and writes the rows and indexes the others read. _The
writer_ is per local store, never per actor or per group.
_Avoid_: leader, primary, owner, master

**Reader**:
Every instance of a local store that is not its writer. It runs no stream and
fetches no window of its own; it reads what the writer published, and becomes
the writer only when the writer claim moves to it.
_Avoid_: follower, secondary, mirror, replica

**Election**:
The host-supplied mechanism — Web Locks, a broadcast lease — that decides which
instance holds the writer claim and tells the others when it moves. A host with
a single instance has none: it is the writer as a constant, not the winner of an
uncontested election.
_Avoid_: vote, consensus, leader election, lock

**Writer claim**:
The store-wide claim `StoreCoordination.claim()` makes: "let me write this local
store", granted to one instance at a time. The client asks on `subscribe()`, and
a refusal leaves it a _Reader_ until a promotion. Distinct from a _Hold_, which
is a counted hold on one component of one row's value inside one instance: a
writer claim decides who writes the store, a hold decides who keeps a value
_Resident_. The method keeps the name because #985 fixed the interface.
_Avoid_: lock, ownership, lease, leader

**Write unit**:
One queued write an adapter commits as a whole: on IndexedDB one readwrite
transaction over every store the write touches, and in memory the bare store
calls ordered by the write queue (ADR 0010). An append's log entry, component
rows and indices, applied position and tail repair are one write unit.
_Avoid_: transaction, batch

**Write scope**:
The adapter-owned handle a write unit passes through the store operations that
join it, carrying the unit's transaction on IndexedDB and absent in memory.
_Avoid_: context, handle

### Presence

**Presence**:
Ephemeral state an actor broadcasts about where it is or what it is doing on an
entity. Never durable, never in the Action log, and lossy on disconnect — the
one primitive outside the replication contract.
_Avoid_: cursor state, awareness, ephemeral data

**Presence channel**:
A named, declared slice of an entity's presence — `cursor`, `camera`, `tool` —
with its own value schema, send debounce, receive TTL, and entry cap.
_Avoid_: topic, room, stream, event type

**Peer**:
Another actor observed on a presence channel of an entity: the payload that
actor last sent plus the local time it arrived.
_Avoid_: remote user, collaborator, participant, viewer

**Leave**:
Retract the presence this session announced: send a `null` for each claimed
`(entity, channel)`, so peers drop the actor now instead of aging it out on the
channel TTL. The app calls it when the actor is really gone; `client.close()`
is local teardown and never leaves.
_Avoid_: unload, broadcast absence, release

### Components

**Component**:
A named value attached to an entity, together with the policy that applies to
it: existence, conflict scope, indexing, version. Declared with
`defineComponent`; a bare field builder declares one anonymously.
_Avoid_: field, attribute, property, column

**Leaf**:
The merge position: a `{value, update_id, hlc}` envelope, or a map of them keyed
by entry id. Merging happens at leaves and nowhere else.
_Avoid_: cell, slot, atom

**Atomic component**:
A component whose value is one merge position, so a concurrent write replaces
the record whole and its fields cannot tear apart.
_Avoid_: object, struct, record

**Keyed component**:
A component whose value is a key space, so each field holds its own merge
position and a concurrent write to one leaves its siblings alone. An append-only
component (`e.log`) is a keyed component that refuses rewrites: it also refuses
`drop`, `replace`, and tombstone entries, because removal is a new entry or a
`delete` of the row.
_Avoid_: map, sparse, table

**Anonymous component**:
The component a bare field builder declares — one leaf, model-scoped
conflict, version 1. Every field declared before components existed is one.
_Avoid_: plain field, implicit component

**Model**:
The declared component set `defineModel` names, and the unit of permission,
query source, and projection. Which of its components an entity carries is
dynamic; which of them it _may_ carry is fixed by the model. An entity carries
components of exactly one _user_ model: for a user component the model is the
namespace, not a tag. `ebb/*` components are the platform's overlay and may sit
on any row without re-modelling it.
_Avoid_: entity, type, class, table, collection

**Archetype**:
The component set an entity actually carries, as against its model's declared
set. One model's entities occupy one archetype per subset of present
components.
_Avoid_: shape, type

**Existence index**:
The component-keyed index answering "which entities carry this component" —
derived ETS state on the server (rebuilt from `cf_actions` on boot, not a
column family), and one map inside the replica's **row index**. The row index
also owns model → ids, the live adjacency and membership keys, and each row's
carried component set and versions. The server may also keep an optional
**archetype index** (component set → ids) to skip intersecting.
_Avoid_: type index, presence index

**Row index**:
The replica's in-memory index of its rows: one _Index entry_ per row, and the
model, component, edge and membership lookups a query decides on, all derived
from those entries by one function. It holds what a filter or sort reads and no
removable component's value, so a row exists in it whether or not its values
are _Resident_ (ADR 0002). A _Reader_ keeps its own row index, fed the writer's
entries instead of Actions (ADR 0004). Distinct from the _Existence index_,
which is one map inside it, and from the _Action log_, which is the history it
is derived from.
_Avoid_: row cache, entity cache, row table, index map

**Index entry**:
One row's place in the _Row index_: its id, model, row existence and tombstone,
the components it carries with the version each was materialized at, its live
edges, its membership pair, and the leaf and `ebb/*` values that never leave
memory. A removable component is named in the entry but its value is not. The
entry is the unit that crosses from the writer to a reader and the element of a
`ReplicaRecord`; a cold start rebuilds one per row from the durable store
(`rebuildRows`), and the writer derives it from a materialized row (`entryOf`),
and the index diffs it against the previous entry to move every lookup. Not a
row: it has no removable values.
_Avoid_: row record, index row, row summary

**Existence**:
Whether an entity carries a component. Distinct from a leaf's value: a present
leaf holding a tombstone still exists, and an absent component has no value at
all. Never the ephemeral Presence primitive.
_Avoid_: presence, attachment, membership

**Row existence**:
Whether an id's row is committed and not tombstoned, independent of how many
components it carries. A row with zero components exists; only `delete` removes
it. Distinct from _Existence_ (component presence) and from _Materialize_ (a
tombstoned row can be materialized in a cache and still not exist).
_Avoid_: create bit, row presence

**Placeholder**:
A replica row materialized from a component write whose create it has not seen.
Its `exists` bit is false, so content backfill fetches the base; the server's
row itself exists. Distinct from _Row existence_, which the server answers.
_Avoid_: partial row, stub, pending entity

**Tombstone**:
A present leaf whose `value` is `null`: it records that the position was cleared
and keeps an HLC so a later write can still win. A tombstone is a value, not an
absence.
_Avoid_: null, deletion, empty

**Residency**:
Whether the replica holds a component's value right now. Never declared: a
value is resident because an Action applied it or because it was read back from
the entity store. The states are _held_ while a _Hold_ exists, _in grace_ when
no hold exists but a grace period is running, and _absent_ when neither. Any
value whose shape lets it leave memory starts its grace period once it has no
hold, whether a read installed it or an Action applied it. A leaf or `ebb/*`
value stays resident with the row while carried. Distinct from durability,
which is the entity store's.
_Avoid_: loading, tier, cache policy, eviction policy

**Conflict scope**:
The granularity at which a concurrent write is surfaced as a conflict: _field_,
_component_, or _entity_. Declared per component. A field- or component-scope
conflict holds the contested component; an entity-scope conflict holds every
pending write to the row. A _structural_ component opts out of detection
entirely rather than declaring a scope.
_Avoid_: conflict level, conflict granularity

**Component version**:
The declared shape version of one component's value. A bare declaration is
version 1; a component bumps its version when a stored value's shape changes
without a new component name. Versioning by component leaves every sibling on
the row at its own version, so one renamed leaf does not bump the model.
Distinct from _Schema version_, the whole-client handshake number.
_Avoid_: entity version, field version, schema revision

**Read migration**:
An up-only transform from one _Component version_ to the next, declared with
`defineMigration` and applied when a client projects a value whose stored
version is behind the declaration. The Action log and the materialized base
are never rewritten; a missing step in a declared chain fails at
`defineSchema`, and a stored version newer than the declaration fails loudly
on read.
_Avoid_: upgrade, backfill, reconciliation

**Conflict hold**:
The positions an open conflict keeps off the wire: the contested component for
a field- or component-scope loss, the whole subject for an entity-scope loss.
Derived from the durable `conflicted` outbox rows, and named for that module
(`conflict-holds.ts`). Distinct from a residential _Hold_, which keeps a value in
memory.
_Avoid_: lock, block, freeze, pin

**Project**:
Derive the value a reader sees from a component's stored leaves — resolve
declared defaults, hide tombstones. An `optional` component declares no default,
so absence and a cleared leaf both project as `undefined`; only a present value
projects as a value. Distinct from _Materialize_, which derives a row from the
Action log.
_Avoid_: hydrate, denormalize, resolve

**System component**:
A component in the `ebb/` namespace the platform owns and interprets:
`ebb/group`, `ebb/grant`, `ebb/membership`, `ebb/link`. Each is a permission
subject under `ebb`. Group, grant, and membership are atomic rows and declare a
scope owner; `ebb/link` is a **keyed** component of the row it sits on — the
edge's source — keyed `(field, type, target)`, so it names no scope owner and
inherits that row's membership. All four are structural: they are never
surfaced as a conflict.
_Avoid_: system entity type, built-in type

**Kind**:
The atom naming which system component a row carries or a write names:
`:group`, `:grant`, `:membership`, `:link`. It is neither the component's name
(`ebb/group`) nor a model: a row carrying only system components is committed
under the model `ebb`, and a user row has no kind. A delete names no component,
so the kind is what places the row without reading a value.
_Avoid_: system type, component type, row type

**Scope owner**:
The entity whose group set a component's write is authorized and delivered
against: the entity itself, an entity one of its values names, or the entity
carrying it. Declared per component, and only in the `ebb/` namespace.
_Avoid_: fan-out target, ACL subject

**Grant**:
An `ebb/grant` row giving one actor permissions in one group.
_Avoid_: membership, role, permission row

**Archive component**:
A declared component holding superseded values — a document body kept at an
older codec — so an upgrade needs no new entity id.
_Avoid_: history, backup, version

### The component model

**One Update names one component, or the row.** A component Update carries the
component's own value, never a row's field record. `merge` is the only merge
rule; `replace` is refused for a keyed component because it would discard a
concurrent writer's siblings; `drop` detaches a whole component and leaves the
row; `delete` tombstones the row. One entry of a keyed component is not a
`drop`: it is a `merge` whose value tombstones that key.

**Merge granularity is declared per component.** An atomic component is one
merge position; a keyed component is one per key. Nesting one inside another
loses the merge the inner one needs: an atomic value cannot wrap a map or a
log, and a field-map component cannot wrap a log — the parent would replace or
merge the child as part of one record. That is why a document body is two
sibling components, an `engine` leaf and an `updates` log, not one component
holding both.

**The prefix is the brand.** A component is named `<model>/<field>`. For a user
component the namespace is its model, so an entity carries components of exactly
one user model and the server derives the permission subject from the name
without a schema. `ebb/` is the platform's namespace: an `ebb/*` component may
sit on any row, is its own permission subject under `ebb`, and never changes the
row's committed model. A row with only platform components is committed under
`ebb`; `ebb` is not a model an app declares.

**The permission subject is the component the write names.** A grant
`<subject>.<verb|*>` covers a write whose subject is equal to or descends from
the grant's: `note.*` covers `note/body`, and `note/title.*` covers only
`note/title`. A row create or delete names no component and checks the model
(`note.create`). There is no deny: narrowing an actor means rewriting the grant.
Writes can be field-granular; reads are not, because read filtering is a
delivery-boundary property rather than a permission string.

**System components are atomic with immutable keys.** One Update writes the
whole `ebb/group`, `ebb/grant`, or `ebb/membership` value, so a torn one is
unrepresentable; moving a membership or a grant between groups is a delete plus
a create. `ebb/link` is keyed on its source instead, so its key is the edge's
whole identity and one Update can move one edge. A row carries at most one
system component.

**Storage files a row under its committed model.** A row's model entry in the
existence index is the model its `create` named, never the prefix of the
component being written. An `ebb/*` write to a user row adds a component entry
and leaves the model entry alone.

**There is no wire or schema compatibility.** A breaking change resets the
client store and discards server data; there is no alias or deprecation path.
Component versions and read migrations are the in-client upgrade path for one
component's stored shape.

### Systems

**System**:
A deterministic derivation or predicate over the Action log: a _predicate_ on the
write path (validate, scope, authorize) or a _projection_ off the committed log
(index, cache, read model). Never a scheduler, and never a mutation — only an
Action changes state.
_Avoid_: handler, service, processor, job

**Predicate**:
A System on the write path — validate, scope, authorize — deciding whether an
Action may proceed. It reads committed state (the caches and indexes as of the
request's claim) unioned with the earlier Updates of the same Action carried in
the Action itself; it never expects a cache to hold a write the Writer has not
committed. A predicate that needs the request's own prefix — a membership the
Action adds, a link it creates — is handed that prefix, so it neither waits on
the commit it is deciding nor scopes by state that commit has yet to produce.
_Avoid_: check, rule, hook

**Applied ranges**:
The committed ranges the Writer has applied to every derived structure — the
caches and the component index. A range is recorded only once they all hold it,
so a Writer start replays whatever the record does not cover instead of
trusting a partial apply. They are kept as ranges, not as one high-water GSN,
because the Action log has permanent holes: "applied through 1 and 3, but not
2" is a state a single number cannot hold. Every structure applied after the
commit is covered by the record, so a new one needs no reconcile of its own.
_Avoid_: watermark, applied frontier, cursor, offset, applied cursor

### Holds and subscriptions

**Grace period**:
The single waiting period a value whose shape lets it leave memory stays
_Resident_ after it has no _Hold_, before it may leave memory if no hold
returns. A value applied with no hold starts its grace period when it becomes
resident. One setting governs values and inactive results; entering or ending
grace never advances the _Revision_.
_Avoid_: TTL, expiry window, linger time

**Hold**:
One counted hold on a component of one row, inside one replica instance, taken
by a read and released when the read is done or, for a _Subscription_, when it
ends. Several holds can share one resident value. A live hold prevents the
value from expiring; the last release starts one grace period, after which a
value whose shape lets it leave memory leaves if no hold returned. A hold
decides only who keeps a value _Resident_: taking or releasing one never
advances the _Revision_, and a hold never crosses an instance boundary.
Distinct from a _Conflict hold_, which keeps a write off the wire.
_Avoid_: lease, claim, pin, lock, reference count

**Overlay hold**:
The temporary row-level hold an open optimistic overlay takes on the resident
values of its row. It is not a reader's hold and has no release handle; closing
the overlay releases it and the ordinary holds and grace rule applies again.
_Avoid_: pin, lock

**Subscription**:
A live reader of a result or of a row — a mounted screen, a cached query —
which owns the holds its read needs for as long as it is mounted. The last
unsubscribe makes the result inactive but keeps it, and its holds, for the same
grace period, so a remount inside it reads nothing. Decides when memory is
reclaimed: subscriptions end, not a slot count.
_Avoid_: listener, watcher, observer, pin

**Subscription revision**:
The Revision a subscription's result reflects — the position its consumer has
processed. Dispatch advances it only for an entry that was caught up and did not
set it itself, so an in-flight run or a stale inactive result keeps its older
value visible. It is the subscription's one revision: `Subscription.revision`
reports it (the dispatcher's own for an entry no batch has touched since it
caught up), and `SubscriptionWriter.reflected` is always the revision the
published result reflects.
_Avoid_: cursor, watermark, offset

**Dispatch revision**:
The Revision of the last change batch handed to one subscription. It moves when
dispatch reaches the entry, whether or not the consumer's result has caught up.
_Avoid_: watermark, dispatch cursor, offset

**Stranded**:
A subscription whose dispatch bookkeeping threw while evaluating a batch. Its
_Subscription revision_ and _Dispatch revision_ both stay behind, so a later gap
hands it the batch again instead of letting it report an unevaluated batch as
processed.
_Avoid_: failed, lagging, skipped

**Store-backed**:
A row the replica does not have in memory, so the entity store is its source: a
read installs the row and holds the components it reads. A row the replica has
carries a value for every component it knows, so a projected row is never a
silent partial.
_Avoid_: on demand, lazy, cold, windowed

### Queries

**Query**:
A read request over the replica. A `QueryBuilder` builds one; the engine runs
it.
_Avoid_: query token, query spec, query plan

**Result status**:
Whether a Query's result reflects the replica's current revision — _unloaded_
(never run), _stale_ (run at an older revision), _current_ (run at the replica's
revision), _failed_.
_Avoid_: loading, cached, complete, error

**Keyset pagination**:
Resuming a listing from the last row's sort key rather than from an offset, so a
row committed mid-page cannot shift the window. A listing that paginates needs
ordered rows, not a key set.
_Avoid_: offset pagination, cursor

### Schema

**Entity**:
An identified thing in the store, holding a set of components that merge
independently. Its model fixes which components it may carry; which ones it
does carry is its archetype.
_Avoid_: document, object, model

**Row**:
The stored form of an entity: its id, the components it carries, and its
lifecycle stamps. Say _entity_ about the domain, _row_ about storage.
_Avoid_: record, document

**Committed model**:
The model an entity id is known by, set by the row's `create`. Every later write
must name a component that model declares, so an id cannot be re-filed under
another model's permissions.
_Avoid_: wire type, declared type, committed type, relabel, retype

**Field**:
A named position inside a component's value. Fields are not addressed on the
wire; the component is.
_Avoid_: column, property, attribute

**Position path**:
The sequence of field names naming one leaf inside a component — `updates`, or
`runs.abc.text`. Guards and conflict slots name a path, never a bare field name.
_Avoid_: key path, pointer

**Relationship**:
A named, typed link from a source entity to a target entity. Its `type` is the
relationship's name (`dependsOn`), never a model.
_Avoid_: edge, reference, foreign key

**Membership**:
The row scoping an entity to a group. One row per `(entity, group)`, and the pair
is immutable after create; groups and grants carry none.
_Avoid_: scope, acl

**Group**:
The unit of permission and delivery; every entity belongs to at least one. A
group's scope is itself, so it carries no membership row.
_Avoid_: workspace, tenant, room

**App**:
A deployed client of the shared store — `notes`, `issues` — with an entry in
the server's app registry (`/admin/apps`, `<data_dir>/apps.json`): an
operator-facing `name`, a server-minted `id`, and the browser origins it admits
to CORS. Registration admits origins only. Not a tenant, not a credential, and
not an actor for non-browser callers; Groups remain the unit of permission.
_Avoid_: tenant, client identity, origin, service

**App scope**:
The groups an app pulls into its replica, declared per group as `group.apps`.
A sync/residency filter, not an authorization boundary; absent scope means
every app. Separate from origin registration, which only admits browser origins
to CORS.
_Avoid_: permission, ACL, access, filter

### Functions

**Function**:
A named, deployed handler invoked over `POST /functions/:name`, authored with
`defineFunction` and granted by `function.<name>`.
_Avoid_: endpoint, lambda, RPC method

**Invocation**:
One run of a Function for one Subject, committing at most one Action.
_Avoid_: call, request, execution

**Subject**:
The actor an Invocation runs as, whose grants decide whether it may invoke and
what it may read and write.

In the Action log, an Update's `subject_id` is the row it writes — the entity
whose components it names — and an Action stores one delivery scope per
subject id, not one per component (#814).
_Avoid_: caller, user, principal

**Bundle**:
The esbuild output plus the envelope — name, version, digest, entry, RPC
schemas — that names one deployable Function version.
_Avoid_: artifact, package, script

**Runner**:
The Bun process that evaluates a Bundle and runs one Invocation against the
host-call frame protocol.
_Avoid_: worker, sandbox, executor

**Worker**:
The server's transport to one Runner process: its socket, process group, and
deadline.
_Avoid_: runner, pool, sandbox
