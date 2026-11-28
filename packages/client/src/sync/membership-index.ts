/**
 * The `membership` index (#961, #1003, #1010, #1011).
 *
 * Both readers of a membership row key this index by the member entity id: a
 * row subscription declares the entity it watches, and a projected-row query
 * result declares the ids it projects (#1011). Neither states it in the query,
 * so `structuralReads` does not describe it — the consumer declares the
 * dependency itself.
 *
 * The resolver answers in two terms:
 *
 * - `[]` — the change names no key here: it is not a membership row this index
 *   answers for, or its delta names no member on either side. Dispatch touches
 *   nobody.
 * - the keys it names — exactly the member entities the row filed on either
 *   side of the change. The journal's `delta.membership` states the pair on each
 *   side, so the entity a row that is gone, or one that stopped filing, can no
 *   longer state is still named. That is why the resolver never reads the
 *   changed row back.
 */

import { EBB_COMPONENTS } from "@ebbjs/core";
import type { ReplicaChange } from "@ebbjs/storage/replica";

import type { IndexResolver } from "./dependency-index";

/** The derived index a membership row is read by: the member entity id it files. */
export const MEMBERSHIP_INDEX = "membership";

/**
 * The member entities a change moved a membership row between. A result holding
 * entity ids reads the same answer a row subscription does: the keys mean the
 * ids whose membership moved. The delta is complete (ADR 0006), so the pair it
 * names is the whole movement and nothing here falls back to a broader touch.
 */
export const membershipKeys = (change: ReplicaChange): readonly string[] => {
  // A value write elsewhere, or a row entering or leaving a model: not a
  // membership row this index answers for.
  if (change.kind === "content" && !change.components.includes(EBB_COMPONENTS.membership)) {
    return [];
  }
  const { before, after } = change.delta.membership;
  const keys = [before?.entityId, after?.entityId].filter(
    (key): key is string => key !== undefined && key.length > 0,
  );
  return [...new Set(keys)];
};

/** The resolver serving row subscriptions and query results against a membership pair. */
export const membershipResolver: IndexResolver = (change) => membershipKeys(change);
