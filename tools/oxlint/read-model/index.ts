import { eslintCompatPlugin } from "@oxlint/plugins";

import { noStoreQueryByRule } from "./rules/no-store-query-by.ts";

/** Read-model rules protecting the one-reader-per-question invariant (#1038). */
const readModelPlugin = eslintCompatPlugin({
  meta: { name: "read-model" },
  rules: {
    "no-store-query-by": noStoreQueryByRule,
  },
});

export default readModelPlugin;
