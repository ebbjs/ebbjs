---
"@ebbjs/write": minor
---

Subject writes are built, not folded.

`buildSubjectWrites` replaces `foldSubjects`, grouping a batch's Updates into
one entry per subject in first-seen order. The map and its `SubjectWrites`
shape are unchanged.
