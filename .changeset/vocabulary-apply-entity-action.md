---
"@ebbjs/storage": minor
---

The log-applying helpers say **apply**, not fold.

`@ebbjs/storage/replica` exports `applyEntityAction` where it exported
`foldEntityAction`, and the internal `foldEntityActions` both entity stores and
the history view use is now `applyEntityActions`. The projection is unchanged:
an entity's row is derived by applying the Action log to it, so the name says
what the function does.
