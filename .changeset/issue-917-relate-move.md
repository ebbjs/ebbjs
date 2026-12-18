---
"@ebbjs/write": minor
---

`ContextBase.relate` is now async and returns `Promise<void>`, so a one-cardinality edge moves in one Update.

The functions runtime's `ctx.relate` reads the source row through its read-your-writes overlay via `ctx.get`, passes the live targets to `operationCallFor` through `VerbResolution.targetsOf`, and the shared planner emits the combined move Update: the previous key's tombstone plus the new key's presence. A row with no existing edge — or an absent/unreadable source view — still writes presence only, and a many-cardinality `relate` remains an add with no read. Every `ctx.relate` call site awaits it, and the committed runner bundle is rebuilt. (#917)
