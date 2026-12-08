---
"@ebbjs/storage": patch
---

Keep a row's carried component set separate from its resident values (#973).

`RowEntry.components` is the set of components a row bears; it never depends on
whether their values are in memory. The write path now edits that set instead of
re-deriving it from the written row.

Re-deriving was wrong because a row states only the components it holds a value
for: a map-shaped value that left memory is carried without being stated
(ADR 0007 decision 7). Folding a write to one component rebuilt the base row
from the entry plus the resident values, so any removable component whose value
was out of memory vanished from that row — and `entryOf` then reported the row
as no longer carrying it. In the journal that surfaced as an
`existence.removed` for a component the write never touched, so `has`/`hasNot`
and every `exists:` read moved on a value's expiry, which is exactly what
expiry is not allowed to do.

`carriedAfterWrite` (beside `entryOf`) carries the previous set forward, renames
it against the row's current model, adds what the write made the row state, and
removes only what the write `drop`s — the one write that removes a member.
Versions follow the same rule, looked up by field so a model change renames
rather than drops, and a written component is stamped at its declaration.

Loading or removing a value therefore leaves `has` and `components` unchanged,
and a `drop` still moves them.
