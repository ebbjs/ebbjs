import { defineRule } from "@oxlint/plugins";

/**
 * The name of a member expression's property, whether it is read as a static
 * identifier or a computed string literal.
 */
function memberName(node: {
  readonly type?: string;
  readonly computed?: boolean;
  readonly property?: { readonly type?: string; readonly name?: string; readonly value?: unknown };
}): string | null {
  if (node.type !== "MemberExpression") return null;
  const property = node.property;
  if (property === undefined) return null;
  if (node.computed !== true && property.type === "Identifier") return property.name ?? null;
  if (node.computed === true && property.type === "Literal" && typeof property.value === "string") {
    return property.value;
  }
  return null;
}

/**
 * Ban `*.entities.queryBy*` reads outside the storage package and the
 * store-backed permission predicate. "Which rows carry component X?" is the
 * replica row index's question (#1038), except for a predicate that must
 * answer outside the resident scope.
 */
export const noStoreQueryByRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow entity-store queryBy* index reads outside storage and the permission predicate in favor of the replica row index.",
    },
    messages: {
      noStoreQueryBy:
        "Do not read the entity store's `queryBy*` index here; read the replica index instead (#1038).",
    },
  },
  createOnce(context) {
    return {
      MemberExpression(node) {
        const property = memberName(node);
        if (property === null || !property.startsWith("queryBy")) return;
        if (node.object.type !== "MemberExpression") return;
        if (memberName(node.object) !== "entities") return;
        context.report({ node, messageId: "noStoreQueryBy" });
      },
      VariableDeclarator(node) {
        if (node.id.type !== "ObjectPattern") return;
        const init = node.init;
        if (init === null || init === undefined || init.type !== "MemberExpression") return;
        if (memberName(init) !== "entities") return;
        for (const property of node.id.properties) {
          if (property.type !== "Property") continue;
          const key = property.key;
          const name =
            key.type === "Identifier"
              ? key.name
              : key.type === "Literal" && typeof key.value === "string"
                ? key.value
                : null;
          if (name === null || !name.startsWith("queryBy")) continue;
          context.report({ node: property, messageId: "noStoreQueryBy" });
        }
      },
    };
  },
});
