export class MissingComponentError extends Error {
  readonly entityId: string;
  readonly components: readonly string[];

  constructor(entityId: string, components: readonly string[]) {
    super(`Row ${entityId} carries ${components.join(", ")} but no value could be supplied`);
    this.name = "MissingComponentError";
    this.entityId = entityId;
    this.components = components;
  }
}
