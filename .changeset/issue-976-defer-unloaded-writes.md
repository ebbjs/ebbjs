---
"@ebbjs/storage": minor
---

Defer a write to a value that is not in memory (#976).

A component write to a component the row carries whose value has left memory
now advances the row's envelope and carried set and leaves the value absent
for the next materializing read, instead of folding the write over the absence
(`merge(undefined, incoming) = incoming`) and serving a partial value that
masked the store's complete value and could truncate it through
`mirrorReplicaRows`. `composeRow` applies the same rule so an optimistic write
to an absent body composes no partial.

The carried set is matched by field, not by component name: a create that
renames the row renames its carried members while an update can still name the
model it was written under.

`ReplicaOptions.readComponent` now states the premise the deferral relies on:
a read must answer at least as current as every Action the replica has
ingested (the store writes components before publishing; ADR 0008 decision 4).
