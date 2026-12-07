---
"@ebbjs/storage": patch
---

Record which component values may leave memory (ADR 0007).

ADR 0002 left it as "map-shaped values may leave; large single values only when
declared", but #943 deleted the `loading` declaration and the rule in the code is
one unnamed line in `row-index.ts`. ADR 0007 replaces that clause with a shape
rule: a map-shaped component is removable because no filter can match it and no
sort can order it, an atomic component stays resident while the row is held, and
an `ebb/*` value always stays. No declaration surface returns; a value too large
for its shape becomes a keyed component (`e.map`, `e.log`), which is how a
document body is already declared.

No runtime change: the code's behaviour is unchanged. ADR 0002 and ADR 0006 now
point at the decision instead of describing an unbuildable clause, and #975 is
the slice that names, tests and lands the rule.
