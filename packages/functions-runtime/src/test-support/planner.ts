/**
 * Test support: replay a planner fixture through the runtime's write surface.
 *
 * The fixture format and its loader live in `@ebbjs/functions-protocol/testing`, because
 * the client-side fixture test reads the same files. This module adds the two
 * harnesses that are runtime-specific: the client planner path (a batch
 * commit) and the `ctx` path (the buffered verbs).
 */

import { isRowCreate, linkTargets, type Update } from "@ebbjs/core";
import {
  call,
  commit,
  operationCallFor,
  type CommitCapability,
  type OpContext,
  type OperationCall,
  type WriteVerb,
} from "@ebbjs/write";
import { registryFrom, type IdSequence } from "@ebbjs/functions-protocol/testing";

import type { Context } from "../index.ts";
import { createOverlay } from "../overlay.ts";

export {
  fixtureNames,
  idsFrom,
  loadFixture,
  loadSpec,
  mintedIds,
  registryFrom,
  stable,
  type IdSequence,
  type PlannerFixture,
  type SchemaSpec,
} from "@ebbjs/functions-protocol/testing";

/** Run one batch through the client planner path and return its Updates. */
export const planWithClient = async (
  registry: ReturnType<typeof registryFrom>,
  calls: readonly WriteVerb[],
  ids: IdSequence,
  actorId: string,
): Promise<Update[]> => {
  const updates: Update[] = [];
  const capability: CommitCapability = {
    registry,
    actorId,
    freshHlc: () => ids.hlc(),
    generateUpdateId: () => ids.next("u"),
    generateId: (prefix: string) => ids.next(prefix),
    submitRelationshipUpdates: async (batch) => {
      updates.push(...batch);
      return { rejected: [] };
    },
  };

  // Resolve relationship verbs against the state earlier verbs in this batch
  // build up, the same live set the runtime reads through its overlay. The
  // fold stays independent of `createWriteSurface` so a resolution drift on
  // either side of the parity test turns it red. Each operation is dry-run
  // with a separate id seam to advance that state; the real batch still
  // consumes `ids` once in `commit`.
  const buffered = new Map<string, Update[]>();
  const models = new Map<string, string>();
  const groupsByEntity = new Map<string, Set<string>>();
  const overlay = createOverlay({
    updatesFor: (id) => buffered.get(id) ?? [],
    modelOf: (id) => models.get(id),
    readHost: async () => null,
  });
  const groupsOf = (entityId: string): readonly string[] => [
    ...(groupsByEntity.get(entityId) ?? []),
  ];
  let dryTick = 0;
  const dryContext: OpContext = {
    registry,
    actorId,
    ids: {
      updateId: () => `u_state${(dryTick += 1)}`,
      hlc: () => String(111690000000000000n + BigInt((dryTick += 1))),
      newId: (prefix: string) => `${prefix}_state${(dryTick += 1)}`,
    },
  };

  const planned: OperationCall[] = [];
  for (const verb of calls) {
    const rel =
      verb.verb === "relate" || verb.verb === "unrelate"
        ? registry.getRelationship(verb.entity, verb.as)
        : undefined;
    // The verbs the runtime resolves against the live set: a one-cardinality
    // relate and an unrelate that clears the accessor.
    const needsLiveSet =
      rel !== undefined &&
      ((verb.verb === "relate" && rel.sourceCardinality === "one") ||
        (verb.verb === "unrelate" && verb.target === undefined));
    let liveTargets: readonly string[] | undefined;
    if (needsLiveSet) {
      const view = await overlay.read(verb.id);
      liveTargets = view === null ? undefined : linkTargets(view, verb.as, rel.type ?? verb.entity);
    }
    const entry = operationCallFor(registry, verb, {
      groupsOf,
      targetsOf: () => liveTargets,
    });
    if (entry === undefined) continue;
    const result = entry.operation(dryContext, entry.input);
    for (const update of result.updates) {
      const held = buffered.get(update.subject_id);
      if (held === undefined) buffered.set(update.subject_id, [update]);
      else held.push(update);
      if (isRowCreate(update)) models.set(update.subject_id, update.model);
    }
    if (verb.verb === "create") {
      const held = groupsByEntity.get(verb.id) ?? new Set<string>();
      for (const group of verb.groups) held.add(group);
      groupsByEntity.set(verb.id, held);
    }
    planned.push(call(entry.operation, entry.input));
  }
  await commit(planned, capability);
  return updates;
};

const pointerOf = (value: string | { readonly id: string }) =>
  typeof value === "string" ? value : value.id;

/** Apply one semantic verb through the runtime's `ctx`. */
export const applyVerb = async (ctx: Context, verb: WriteVerb): Promise<void> => {
  switch (verb.verb) {
    case "create":
      ctx.create(
        verb.entity,
        { ...verb.fields },
        {
          id: verb.id,
          groups: verb.groups,
          validate: verb.validate,
        },
      );
      return;
    case "update":
      ctx.update(verb.entity, verb.id, { ...verb.patch }, { validate: verb.validate });
      return;
    case "delete":
      ctx.delete(verb.entity, verb.id);
      return;
    case "relate": {
      // A one-cardinality verb takes one target; a many-cardinality one takes
      // the whole FK set, which may be empty.
      const target =
        verb.targets !== undefined
          ? verb.targets.map(pointerOf)
          : verb.target === undefined
            ? []
            : pointerOf(verb.target);
      await ctx.relate(verb.entity, verb.id, verb.as, target);
      return;
    }
    case "unrelate":
      await ctx.unrelate(
        verb.entity,
        verb.id,
        verb.as,
        verb.target === undefined ? undefined : pointerOf(verb.target),
      );
      return;
  }
};
