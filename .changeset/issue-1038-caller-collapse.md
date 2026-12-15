---
"@ebbjs/storage": minor
"@ebbjs/client": minor
---

Collapse the client's dual read model onto the store and the replica (#1038).

Which rows exist or carry a component is read from the replica row index;
a row's durable state or one component's value is read from the row store,
with a value the replica does not hold installed through the replica's store
seam and `MissingComponentError` preserved for a short projection. The
storage-only namespace path is deleted and a narrow `Replica.carriedComponents`
reader is added for the projection path.

A path-ledger test pins the read model each client path consults, and a local
oxlint rule (`read-model/no-store-query-by`) bans `*.entities.queryBy*` reads
outside the storage package's own tests.
