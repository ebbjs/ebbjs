/**
 * Tests for the entity↔group membership row helpers in `entity-group.ts`:
 * narrowing a stored row to a live membership, and resolving one by id
 * through the replica's index and row store.
 */

import { describe, expect, it } from "vitest";
import type { Entity } from "@ebbjs/core";
import { createReplica } from "@ebbjs/storage/replica";
import type { Replica } from "@ebbjs/storage/types";

import { liveMembership, readEntityMemberships, readMembership } from "./entity-group";
import { membershipRow, seedReplicaRow } from "./test-utils";

describe("liveMembership", () => {
  it("carries the row id alongside the entity and group ids", () => {
    const row = membershipRow("eg_1", "t1", "g1");
    expect(liveMembership(row)).toEqual({ membershipId: "eg_1", entityId: "t1", groupId: "g1" });
  });

  it("returns null for a tombstoned membership row", () => {
    const row = membershipRow("eg_1", "t1", "g1", "9");
    expect(liveMembership(row)).toBeNull();
  });

  it("returns null when a required id is missing", () => {
    const row = membershipRow("eg_1", "t1", undefined);
    expect(liveMembership(row)).toBeNull();
  });
});

describe("readMembership", () => {
  const replicaWith = (rows: readonly Entity[]): Replica => {
    const replica = createReplica();
    for (const row of rows) seedReplicaRow(replica, row);
    return replica;
  };

  it("resolves a live membership row by its id", async () => {
    const row = membershipRow("eg_1", "t1", "g1");
    await expect(readMembership(replicaWith([row]), "eg_1")).resolves.toEqual({
      membershipId: "eg_1",
      entityId: "t1",
      groupId: "g1",
    });
  });

  it("returns null for a row that carries no ebb/membership component", async () => {
    const row: Entity = {
      id: "eg_1",
      model: "todo",
      data: { fields: { title: { value: "Ship", update_id: "u" } } },
      exists: true,
      created_hlc: "1",
      updated_hlc: "1",
      deleted_hlc: null,
      last_gsn: 0,
    };
    await expect(readMembership(replicaWith([row]), "eg_1")).resolves.toBeNull();
  });

  it("returns null for a missing row", async () => {
    await expect(readMembership(replicaWith([]), "eg_1")).resolves.toBeNull();
  });
});

describe("readEntityMemberships", () => {
  const replicaWith = (rows: readonly Entity[]): Replica => {
    const replica = createReplica();
    for (const row of rows) seedReplicaRow(replica, row);
    return replica;
  };

  it("reads the member's live membership rows from the replica index", async () => {
    const replica = replicaWith([
      membershipRow("eg_2", "t1", "g2"),
      membershipRow("eg_1", "t1", "g1"),
      membershipRow("eg_3", "t2", "g3"),
    ]);
    await expect(readEntityMemberships(replica, "t1")).resolves.toEqual([
      { membershipId: "eg_1", entityId: "t1", groupId: "g1" },
      { membershipId: "eg_2", entityId: "t1", groupId: "g2" },
    ]);
  });
});
