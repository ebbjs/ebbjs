# @ebbjs/storage

Local-first storage adapters for the ebbjs client. Provides an interface for caching and querying entity data, with in-memory and IndexedDB implementations.

## Install

```bash
npm install @ebbjs/storage
npm install idb              # only for @ebbjs/storage/indexeddb
```

Node `>=22.8.0`. The root entry is types-only; runtime imports come from a
subpath:

```typescript
import type { StorageAdapter } from "@ebbjs/storage";
import { createMemoryAdapter } from "@ebbjs/storage/memory";
// also: @ebbjs/storage/indexeddb, @ebbjs/storage/replica, @ebbjs/storage/types
```

## Components

| Component          | Purpose                                                                                                                                                                                   |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **ActionLog**      | Append-ordered log of received actions. `append` returns the newly-added Updates plus a log-local `position`; `readTail` replays a watermark. Also provides entity-level history queries. |
| **EntityStore**    | Durable per-component row store. Handles `get` (by ID), `query` (by model), per-component reads/writes, and rebuilding the replica row list on a cold start.                              |
| **CursorStore**    | Per-group GSN cursor tracking for sync resumption.                                                                                                                                        |
| **OutboxStore**    | Durable buffer of locally-authored Actions awaiting acknowledgement, keyed by `action.id`.                                                                                                |
| **ReplicaStore**   | Single-slot persistence for the replica's row list (`ReplicaRecord`: format, position, revision, `RowEntry[]`). A fast path only — an absent or corrupt record reads as `null`.           |
| **StorageAdapter** | Unified interface composing all components. `createMemoryAdapter()` returns a full in-memory implementation.                                                                              |

## Usage

```typescript
import { createMemoryAdapter } from "@ebbjs/storage/memory";

const storage = createMemoryAdapter();

// Append an action (writes its components durably in the same call)
await storage.actions.append(action);

// Get a single entity from the durable row store
const entity = await storage.entities.get("todo_1");

// Query all entities of a type
const todos = await storage.entities.query("todo");
```

## Architecture

The action log is the source of truth and the row store is a durable per-component current-state view: appending an action writes its components and advances a durable applied position in the same call, so reads never replay the log. A cold start rebuilds the replica's row list from the durable store without reading map-shaped component values.

```
Client receives action
        │
        ▼
  ActionLog.append()
        │
        ▼
  EntityStore.writeComponents() — writes rows, components, indices and appliedPosition
        │
        ▼
  EntityStore.get() / .query() — reads the durable row store
```

## Constraints

- **Write path lives in `@ebbjs/client`** — the storage layer ships the durable `OutboxStore`, while flush policy, retry, and acknowledgement semantics belong to the client outbox
- **Conflict detection and resolution live in `@ebbjs/client`** — a detected LWW loser is a `conflicted` status plus payload on its own outbox row; storage ships only the durable `OutboxStore`, not a conflict table
- **Actions are append-only** — never modified or deleted; rollbacks handled by compensating actions
- **Components are written eagerly** — an append lands its component writes in the durable row store before returning
- **HLC + lexicographic tiebreak** — same merge semantics as server (higher HLC wins, tiebreak by `update_id`)

## Future Adapters

- **SQLite** — persistent browser/storage adapter
- **Subscribe / Outbox** — push-style subscriptions and the write outbox
  live in `@ebbjs/client` (see
  [Epic #115](https://github.com/ebbjs/ebbjs/issues/115) and
  [#132](https://github.com/ebbjs/ebbjs/issues/132)).
