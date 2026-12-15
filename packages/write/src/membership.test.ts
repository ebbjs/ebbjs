/**
 * Unit tests for the membership checker — the client-side resolution of
 * a system write's fan-out group set, and the `last_membership` net
 * delta that mirrors the server's #264 rule.
 */

import { describe, expect, it } from "vitest";
import { componentName, EBB_COMPONENTS, type EbbComponentKind, type Update } from "@ebbjs/core";

import {
  buildSubjectWrites,
  lastGrantViolation,
  lastMembershipViolation,
  membershipScope,
  resultingGroups,
  type LiveGrant,
  type MembershipView,
} from "./membership";

const view = (overrides: Partial<MembershipView> = {}): MembershipView => ({
  groupsOf: () => [],
  groupOfMembership: () => undefined,
  ...overrides,
});

interface UpdateSpec {
  readonly subject_id: string;
  /** The platform kind the row carries, or a user model's name. */
  readonly kind: EbbComponentKind | string;
  readonly method?: Update["method"];
  /** A platform row's whole value, or a user row's field map. */
  readonly value?: Record<string, unknown>;
}

/** A platform row is one atomic Update; a user row is one per field. */
const update = (spec: UpdateSpec): Update[] => {
  const method = spec.method ?? "replace";
  if (method === "delete") {
    return [{ id: "u_1", subject_id: spec.subject_id, method: "delete", data: null }];
  }
  const platform = ["group", "grant", "membership", "link"].includes(spec.kind);
  if (platform) {
    return [
      {
        id: "u_1",
        subject_id: spec.subject_id,
        component: EBB_COMPONENTS[spec.kind as EbbComponentKind],
        method: "replace",
        data: { value: spec.value, update_id: "u_1" },
      },
    ];
  }
  return Object.entries(spec.value ?? {}).map(
    ([field, value]): Update => ({
      id: `u_1_${field}`,
      subject_id: spec.subject_id,
      component: componentName(spec.kind as string, field),
      method: "replace",
      data: { value, update_id: "u_1" },
    }),
  );
};

describe("membership checker — fan-out scope", () => {
  it("resolves a group to its own id", () => {
    const scope = membershipScope(
      update({ subject_id: "g_1", kind: "group", value: { name: "Team" } }),
      view(),
    );
    expect(scope).toEqual(["g_1"]);
  });

  it("resolves a grant to the group its value names", () => {
    const scope = membershipScope(
      update({
        subject_id: "gm_1",
        kind: "grant",
        value: { actor_id: "a_1", group_id: "g_2", permissions: [] },
      }),
      view(),
    );
    expect(scope).toEqual(["g_2"]);
  });

  it("resolves a membership put to the group its value names", () => {
    const scope = membershipScope(
      update({
        subject_id: "eg_1",
        kind: "membership",
        value: { entity_id: "todo_1", group_id: "g_3" },
      }),
      view(),
    );
    expect(scope).toEqual(["g_3"]);
  });

  it("resolves a membership delete through the membership row's group", () => {
    const scope = membershipScope(
      update({ subject_id: "eg_1", kind: "membership", method: "delete" }),
      view({ groupOfMembership: (id) => (id === "eg_1" ? "g_4" : undefined) }),
    );
    expect(scope).toEqual(["g_4"]);
  });

  it("resolves a link through the groups of the row that carries it", () => {
    // The edge is a component of its source, so the subject *is* the source.
    const scope = membershipScope(
      update({
        subject_id: "todo_1",
        kind: "link",
        value: { list: { todo: { list_1: true } } },
      }),
      view({ groupsOf: (id) => (id === "todo_1" ? ["g_5", "g_6"] : []) }),
    );
    expect(scope).toEqual(["g_5", "g_6"]);
  });

  it("returns an empty scope when the subject cannot be resolved", () => {
    expect(
      membershipScope(update({ subject_id: "eg_1", kind: "membership", method: "delete" }), view()),
    ).toEqual([]);
    expect(membershipScope(update({ subject_id: "todo_1", kind: "link" }), view())).toEqual([]);
    expect(membershipScope(update({ subject_id: "todo_1", kind: "todo" }), view())).toEqual([]);
  });

  it("unions a batch's scopes, sorted and de-duplicated", () => {
    const scope = membershipScope(
      [
        ...update({
          subject_id: "eg_1",
          kind: "membership",
          value: { entity_id: "todo_1", group_id: "g_2" },
        }),
        ...update({ subject_id: "eg_2", kind: "membership", method: "delete" }),
        ...update({
          subject_id: "eg_3",
          kind: "membership",
          value: { entity_id: "todo_2", group_id: "g_1" },
        }),
      ],
      view({ groupOfMembership: (id) => (id === "eg_2" ? "g_2" : undefined) }),
    );
    expect(scope).toEqual(["g_1", "g_2"]);
  });
});

describe("membership checker — building a batch's subject writes", () => {
  const create = (subjectId: string, model: string): Update => ({
    id: `u_create_${subjectId}`,
    subject_id: subjectId,
    model,
    method: "create",
    hlc: "hlc_1",
    data: null,
  });

  it("scopes a create-only row to the entity's groups", () => {
    const scope = membershipScope(
      [create("todo_1", "todo")],
      view({ groupsOf: (id) => (id === "todo_1" ? ["g_1"] : []) }),
    );

    expect(scope).toEqual(["g_1"]);
  });

  it("lets the create decide the row's model, whichever Update arrives first", () => {
    const component = update({ subject_id: "todo_1", kind: "note", value: { title: "x" } });

    expect(buildSubjectWrites([create("todo_1", "todo"), ...component]).get("todo_1")?.model).toBe(
      "todo",
    );
    expect(buildSubjectWrites([...component, create("todo_1", "todo")]).get("todo_1")?.model).toBe(
      "todo",
    );
  });

  it("does not let an overlay name the row's model", () => {
    const edge = update({ subject_id: "todo_1", kind: "link", value: { map: {} } });

    // The overlay never supplies a model, so an unknown row stays unknown and
    // a row another component named keeps that name.
    expect(buildSubjectWrites(edge).get("todo_1")?.model).toBeUndefined();
    expect(
      buildSubjectWrites([
        ...update({ subject_id: "todo_1", kind: "note", value: { title: "x" } }),
        ...edge,
      ]).get("todo_1")?.model,
    ).toBe("note");
  });
});

describe("membership checker — last membership net delta", () => {
  it("keeps groups that are put and not removed", () => {
    expect(resultingGroups(["g_1"], { puts: ["g_2"], removedGroups: [] })).toEqual(["g_1", "g_2"]);
  });

  it("drops a removed group when no put re-adds it", () => {
    expect(resultingGroups(["g_1", "g_2"], { puts: [], removedGroups: ["g_1"] })).toEqual(["g_2"]);
  });

  it("cancels a removal when the same Action re-adds the group", () => {
    expect(resultingGroups(["g_1"], { puts: ["g_1"], removedGroups: ["g_1"] })).toEqual(["g_1"]);
  });

  it("swapping the last membership for a new group survives", () => {
    expect(resultingGroups(["g_1"], { puts: ["g_2"], removedGroups: ["g_1"] })).toEqual(["g_2"]);
  });

  it("refuses a delta that nets the entity to zero owning groups", () => {
    const violation = lastMembershipViolation(["g_1"], { puts: [], removedGroups: ["g_1"] });
    expect(violation).toContain("no owning group");
  });

  it("defers when the local view cannot say whether the entity is unowned", () => {
    expect(
      lastMembershipViolation(undefined, { puts: [], removedGroups: ["g_1"] }),
    ).toBeUndefined();
    expect(lastMembershipViolation([], { puts: [], removedGroups: ["g_1"] })).toBeUndefined();
  });

  it("allows a delta that leaves at least one owning group", () => {
    expect(
      lastMembershipViolation(["g_1", "g_2"], { puts: [], removedGroups: ["g_1"] }),
    ).toBeUndefined();
  });
});

describe("membership checker — last group member net delta", () => {
  const member = (id: string, permissions: readonly string[], groupId = "g_1"): LiveGrant => ({
    id,
    groupId,
    permissions,
  });

  it("refuses removing the group's last capable member", () => {
    const violation = lastGrantViolation([member("gm_1", ["group.*"])], {
      removedIds: ["gm_1"],
      upserts: [],
    });
    expect(violation).toContain("no member that can administer it");
  });

  it("allows removing one of two capable members", () => {
    expect(
      lastGrantViolation([member("gm_1", ["group.*"]), member("gm_2", ["group.*"])], {
        removedIds: ["gm_1"],
        upserts: [],
      }),
    ).toBeUndefined();
  });

  it("counts an empty-list member as incapable when the capable one is removed", () => {
    const violation = lastGrantViolation([member("gm_1", ["group.*"]), member("gm_2", [])], {
      removedIds: ["gm_1"],
      upserts: [],
    });
    expect(violation).toContain("no member that can administer it");
  });

  it("refuses emptying the group's only non-empty permission list", () => {
    const violation = lastGrantViolation([member("gm_1", ["group.*"])], {
      removedIds: [],
      upserts: [{ id: "gm_1", permissions: [] }],
    });
    expect(violation).toContain("no member that can administer it");
  });

  it("allows patching one of several members to an empty list", () => {
    expect(
      lastGrantViolation([member("gm_1", ["group.*"]), member("gm_2", ["group.*"])], {
        removedIds: [],
        upserts: [{ id: "gm_1", permissions: [] }],
      }),
    ).toBeUndefined();
  });

  it("defers when the local view cannot say whether the group is unowned", () => {
    expect(lastGrantViolation(undefined, { removedIds: ["gm_1"], upserts: [] })).toBeUndefined();
    expect(lastGrantViolation([], { removedIds: ["gm_1"], upserts: [] })).toBeUndefined();
  });
});
