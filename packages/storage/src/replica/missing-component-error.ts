/** A read could not supply a component the row carries (#974). */
export class MissingComponentError extends Error {
  readonly entityId: string;
  readonly components: readonly string[];

  constructor(entityId: string, components: readonly string[]) {
    super(
      `entity "${entityId}" carries ${components.map((component) => `"${component}"`).join(", ")} but no value could be supplied`,
    );
    this.name = "MissingComponentError";
    this.entityId = entityId;
    this.components = components;
  }
}
