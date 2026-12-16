---
"@ebbjs/storage": minor
"@ebbjs/client": minor
---

Collapse the client's dual read model onto the store and the replica (#1038).

Which rows exist or carry a component is read from the replica row index;
a row's durable state or one component's value is read from the row store,
with a value the replica does not hold installed through the replica's store
seam and `MissingComponentError` preserved for a short projection. The
storage-only namespace path is deleted, `namespace.getRow` treats a row the
replica does not hold as absent instead of falling back to the store, and a
narrow `Replica.carriedComponents` reader is added for the projection path.
`Replica` takes a `readCarried` seam so a cold read of an unheld row installs
the full carried set while reading only the requested component.

Permission predicates are the explicit exception: committed rows, memberships
and grants are read from the durable store so local checks answer for rows
outside the resident scope. Draft verbs hydrate the replica through the action
capability before resolving reads, so a cold client resolves its membership
and relationship targets against the durable view rather than an empty index.
The path-ledger test pins the read model each
client path consults, and a local oxlint rule (`read-model/no-store-query-by`)
bans `*.entities.queryBy*` reads outside the storage package's own tests and
the permission predicate.
