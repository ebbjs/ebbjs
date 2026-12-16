import { defineEntityStoreTests } from "../testing/entity-store.test-suite";
import { createMemoryActionLog } from "./action-log.memory";
import { createMemoryEntityStore } from "./entity-store.memory";

defineEntityStoreTests({
  name: "Memory",
  factory: () => {
    const actionLog = createMemoryActionLog();
    const entityStore = createMemoryEntityStore();
    return { actionLog, entityStore };
  },
});
