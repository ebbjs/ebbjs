# 0007 — Removability follows from a component's shape, not from a declaration

**Status:** accepted

The removal switch (#973, #975, #977) needs a rule for which values may leave
memory. ADR 0002 stated it as "map-shaped components may leave when nothing
holds them; large single values may leave only when declared", and the
declaration it named no longer exists: `loading` was deleted by #943. This
decision states the rule without one. What may leave a row's memory follows from
the component's shape and subtree, which is the same fact the query engine
already reads.

## Context

ADR 0002 separated "the row exists" from "its values are in memory" and left the
second question as policy. The policy it wrote needed two things that no longer
line up:

- **A declaration.** "Large single values may leave only when declared" assumed a
  per-component residency declaration on the schema. #933/#943 removed it:
  residency is decided by leases, and durability never changes. ADR 0002's own
  Consequences say residency is "never declared", so the declaration clause
  contradicted the model it was introducing.
- **A shape test, unnamed.** The code that shipped (#971) reduces the rule to one
  line in `row-index.ts`: `component.startsWith("ebb/") || !isFieldMap(value)`.
  ADR 0006 lists that line as a transitional wart and names #975 as what deletes
  it. #975 as filed would replace it with the declaration #943 removed, which
  re-opens the surface rather than closing it.

The shape test is not a shortcut. A filter cannot match a map-shaped component:
`matchesFieldValue` answers `false` for any `isFieldMap` value, because a map
envelope is not a scalar a caller compares against. A sort refuses one outright:
`compareFieldValues` throws for a non-scalar. So a map-shaped value is a value
the query engine never reads to decide _which_ rows a read returns or _where_
they sort — which is exactly the set ADR 0002 requires to stay resident. The
engine consults a map's entries in one place, when a read projects the component
itself, and that is a component read.

`e.log(entry)` (#778) is a map, so the document epic (#775) makes the case
concrete: a body declared as a log is map-shaped and therefore already removable
under the shipped rule, while the same body declared as one atomic leaf is not.
That distinction is the whole decision, and it is the app's to make by how it
declares the component — not by a flag on it.

## Decision

1. **Two questions, kept apart.** _Removability_ is a property of a component:
   whether its value may leave memory at all. _Residency_ is the state of one
   value: whether it is in memory right now. Removability is computed from the
   name and shape and never changes; residency is the lease table's answer and
   changes on every claim and release (#972 owns its lifetimes).

2. **A value may leave memory when no filter or sort can read it, except a system
   component.**

   - **Map-shaped component — removable.** A filter never matches it and a sort
     refuses it, so its absence cannot change which rows a query sees or where
     they sort. This covers `e.map`, `e.log`, and every nested map.
   - **Atomic component — always resident while the row is held.** A leaf is what
     filters and sorts read. No declaration widens or narrows this.
   - **`ebb/*` value — always resident, even when map-shaped.** `ebb/link` is a
     map and its edges are the row index's adjacency, so the map-shaped rule
     cannot be allowed to take it. The platform's set is closed at four
     components (`ebb/group`, `ebb/grant`, `ebb/membership`, `ebb/link`); the
     `ebb/` prefix, not a list, is what enforces the rule, so a fifth system
     component is resident without a caller noticing.

3. **No declaration surface.** `loading` and its siblings stay deleted (#943).
   This decision does not add a per-component residency flag, a size threshold, or
   a model-level materialization policy. A component's shape is the declaration.

4. **A value too large for its shape is a modelling problem with an existing
   answer.** An app whose single atomic value will not fit makes it a keyed
   component — `e.map` for last-writer-wins keys, `e.log` for append-only entries
   — and it becomes removable. That is #775's answer for document bodies: a body
   is a log of entries, not one large value. The platform does not grow a flag to
   accommodate a body it already has a shape for.

5. **No budget decides removability.** #992 may cap the values no claim holds. It
   may not make an atomic value removable, and it cannot shrink the row index,
   because the values a mirror holds are the index (#989, #975), not claim-held
   copies.

6. **Removability is what a mirror may omit.** A `RowEntry` names the components a
   row carries and never the values it does not hold (ADR 0004 decision 5). A
   reader gets such a value from the per-component store (#980), read-only, and
   never from the writer.

7. **A row keeps its entry whatever happens to its values.** Existence, the
   carried component set, versions, edges and membership never depend on whether
   a value is in memory (#973, #979). A load or an expiry moves a value; it never
   moves a row.

## Consequences

- `isAlwaysResident`'s `ebb/` check stops being policy-in-code. It becomes the
  rule above, in one named function with a shape predicate, and #972 can test it
  without timers or storage: a state machine over (component, shape, lease state)
  whose transitions are pure.
- #975 has a written rule and a test rather than a declaration to design. Its
  acceptance is "the rule is written down and tested", which this decision makes
  reachable immediately.
- The removal switch no longer waits on a schema decision. #975 is a rule, #973 is
  a carried-set assertion that already holds, and #977 is the row-list snapshot.
- A component's removability is decided per row, because a map-shaped value is a
  map on every row that carries it. The one asymmetry to watch is a component that
  is a map on one row and atomic on another, which a model's schema makes
  impossible in practice but the rule does not forbid: the entry is derived per
  row, so it stays correct either way. System components are the exception on
  purpose — `ebb/link` is a map and must stay — and the prefix rule is what keeps
  it.
- A map-shaped component is one residency unit: the whole value leaves at once.
  That is enough for the epic's finish line, where a body is a log that is not in
  the index at all. A log large enough to need _per-entry_ residency is a
  different change, named below.
- The epic's value-bound fixture becomes reachable. With bodies declared as logs,
  ADR 0002's 2,000 × 64 KiB case is a set of removable values rather than a set of
  atomic ones, so #975 plus #976 is what frees it.

## What this decision does not change

- **Residency lifetimes.** Leases, the single grace period, and "taking or
  releasing a claim never advances the revision" are unchanged; #972 moves the
  mechanism into its own module without re-deciding it.
- **What the row index holds.** Leaves and `ebb/*` values stay in `RowEntry.fields`
  (ADR 0002 decision 1). This decision names why, and gives the rule one owner.
  Note that the shipped check already reads the prefix before the shape for exactly
  this reason: `ebb/link` is a map.
- **`covered` and component dispatch keys.** ADR 0006's argument stands.
- **A read's contract.** "A read that selects N components returns all N or fails
  loudly" is #974, and this decision is what makes it enforceable: after this
  rule, a missing selected value is a store miss, never a silently absent field.
- **Log retention and compaction.** Unchanged and elsewhere (#123, #665).

## Alternatives

- **Restore a declaration — `loading: "lazy"`, `removable: true`, or a size
  threshold on the component.** Rejected: it puts a second source of truth about a
  value's shape beside the shape itself, it is a per-component knob for something
  a shape already answers, and the schema road was already built and reverted
  (#933, #943). ADR 0002's own residency rule is "never declared"; this keeps the
  two halves consistent.
- **Let an atomic value leave memory.** Rejected. A filter would silently miss
  rows and a sort would throw — the two failures ADR 0002 and #968 exist to
  prevent.
- **Per-entry residency inside a map component.** Deferred, not rejected: it is
  the natural next step for a body that is itself too large to hold whole, and it
  needs the per-component store (#980) to serve one entry. It changes
  `RowEntry`'s residency unit, so it deserves its own slice and a measurement.
- **A size cap with LRU eviction as the rule (#992).** Rejected as the rule: query
  cost would then depend on memory pressure, which ADR 0002 already rejected.
- **Evict whole rows instead of values.** Rejected: a query would lose rows it
  should see, which is the shape of failure that started the epic (#957's
  candidate rule, ADR 0002's first rejected alternative).

## Transitional, and what deletes it

| Thing                                     | Why it exists                                   | Deleted by |
| ----------------------------------------- | ----------------------------------------------- | ---------- |
| `isAlwaysResident`'s unnamed `ebb/` check | The rule above, before it had a name and a test | #975       |
| Values in memory with no budget           | Removability is by shape; a cap is optional     | #992       |

References: #965, #968, #971, #972, #973, #975, #976, #979, #980, #992, #933,
#943, #778, #775, ADR 0002, ADR 0004, ADR 0006.
