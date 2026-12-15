---
"@ebbjs/storage": minor
"@ebbjs/client": minor
---

A read that cannot supply a selected component fails loudly (#974).

`Replica.read(id, components)` and `Replica.hold(id, components)` now reject
with a new public `MissingComponentError` when the row exists and carries a
requested component whose value no load could supply. `null` still means only
"no row with this id" (or the wrong model, which the namespace decides).
`MissingComponentError` carries the row's `entityId` and the missing
`components`, and is exported from `@ebbjs/storage/replica` and from
`@ebbjs/client` so a caller of `get`/`query` can catch it.

Whole-row `get`, `get(id, { select })` and query projections propagate the same
failure instead of projecting a partial row. A query with a retained result
ends in `status: "failed"` with the error rather than serving a short row.

The guarantee is **carried-only**: a component the row does not carry has no
value to supply and stays legitimately absent (or resolves its declared
default), so selecting an unwritten optional or defaulted field still yields
`undefined`/the default. Only a component the row's carried set names, which a
cold read could not produce, is an error. See ADR 0007.
