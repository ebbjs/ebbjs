# Agents

## Code Style

- Prefer functional style over OO: pure functions, immutable data,
  avoid class hierarchies and inheritance.
- Comments document intent for future maintainers. Don't narrate
  what the code does or explain choices visible in the code.

## Client replica and query engine

- Read `docs/adr/0006-change-movement.md` before changing
  `packages/storage/src/replica/**` or
  `packages/client/src/sync/{query,subscription,index,dependency}*`. It names
  what is transitional, which issue deletes it, and which mechanisms are
  load-bearing (`covered`, component dispatch keys).
- Vocabulary lives in `CONTEXT.md`; decisions live in `docs/adr/`. A change
  that contradicts an ADR needs a new ADR, not a comment.

## Worktrees

- `ebb_server/deps` is git-ignored and holds a ~50 minute RocksDB build. Before
  running any `mix` command in a fresh worktree, run
  `bash scripts/ebb-server-deps.sh` (`pnpm install` already does) so the
  checkout shares an existing build instead of recompiling it.
- That makes `ebb_server/deps` a symlink into another worktree. Never run
  `mix deps.clean`, `mix deps.update`, or a lockfile-following `mix deps.get`
  there; they write through the link into the shared tree.
- The embedded gateway is `tssp`, a separate Go project at
  `github.com/drewlyton/tssp`, pinned by `scripts/build-tssp.sh`. Do not add Go
  code here; its tests live in that repository. The BEAM contract is pinned in
  `ebb_server/test/support/gateway_contract.json`.
