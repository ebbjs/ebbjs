import type { Context } from "../../src/index.ts";

import { schema } from "./schema.ts";

export { schema };

interface Params {
  readonly todo_id: string;
  readonly old_project_id: string;
  readonly new_project_id: string;
}

/**
 * Moves a seeded todo's one-cardinality project edge to a different target.
 * The runtime reads the source row through the overlay, so the old key's
 * tombstone and the new key's presence leave as one `ebb/link` Update.
 */
export const moveOneCardinalityEdge = async (ctx: Context, params: Params) => {
  await ctx.relate("todo", params.todo_id, "project", params.new_project_id);
  return {
    todo_id: params.todo_id,
    old_project_id: params.old_project_id,
    new_project_id: params.new_project_id,
  };
};
