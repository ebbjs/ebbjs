---
"@ebbjs/storage": minor
---

Pool the row index's ids, component names and edge relations (#989).

The replica's `RowIndex` keeps one ref-counted copy of each id, component/model name and edge
relation, pools entries as they are set, keys the derived model/component maps by numeric
handles, and nests edge adjacency under numeric relation and target keys. Version stamps are
accounted against numeric component handles, so `replica.bytes().index` no longer repeats the
same id and component strings across every map. The benchmark heap account now charges the
replica for the entries it actually retains rather than the fresh fixture objects.
