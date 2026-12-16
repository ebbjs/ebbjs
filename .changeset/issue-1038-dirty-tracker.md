---
"@ebbjs/storage": minor
"@ebbjs/client": minor
---

Delete the dirty tracker and the entity store's action-log replay; the row store
is current at append and records a durable applied position for crash-tail
repair (#1038).

The entity store no longer replays the log in `get` or materializes dirty rows
before reads; both adapters write an appended Action's components durably in
the same call and advance `appliedPosition` in that transaction. A re-delivered
Action whose position the store has not applied replays the whole Action, and a
prior gap is reconciled from the log before the watermark advances, so the
watermark cannot skip missing rows. `appendMany` advances it to the highest
position in the page, not the last entry's position. The dual-run oracle folds
the log in delivery order, matching the eager store, so an out-of-order
component drop for a row the replica has never held is a no-op instead of an
orphan replayed by gsn.
