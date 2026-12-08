---
"@ebbjs/storage": minor
---

State and test which component values may leave memory (#975).

`row-index.ts` exports `isRemovable(component, value)`, the one place that
decides removability, replacing `isAlwaysResident`'s unnamed check:

- a **map-shaped** user component may leave memory — a filter never matches one
  and a sort refuses one, so its absence cannot change which rows a query sees
  or where they sort;
- an **atomic** component stays while the row is held, because a leaf is what
  filters and sorts read;
- an **`ebb/*`** value stays even when map-shaped, and the prefix is consulted
  before the shape. `ebb/link` is a map and its keys are the row index's
  adjacency, so the shape rule cannot be allowed to take it. The prefix rather
  than a list means a fifth system component is resident without a caller
  noticing.

`entryOf` uses the rule to pick the values an entry keeps, so the rule decides what
an entry holds and therefore what is ever droppable. `dropResidentValue` checks it
too before expiring a value: today the value cache only ever holds components
`entryOf` already classified as removable, so that check is defence rather than a
branch that fires, but it is where the rule meets the lease table and it is what
keeps the two from drifting. Removability is fixed by the component's name and
shape; residency stays the lease table's answer. No
declaration surface returns: no per-component flag, no size threshold, no
`loading`. A value too large for its shape becomes a keyed component (`e.map`,
`e.log`). ADR 0007.
