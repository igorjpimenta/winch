import { test } from "node:test";
import assert from "node:assert/strict";
import { ownershipGate } from "../../../../src/tools/ownership.js";

const IDENTITY = { harness: "test", agent: "atlas", session: "s" };
const ITEM = { assignee_agent: "other" };

test("ownershipGate enforces the assignee unless the access bypasses ownership", () => {
  assert.equal(ownershipGate({ access: null, item: ITEM, identity: IDENTITY }).ok, false);
  assert.equal(ownershipGate({ access: { bypassOwnership: false }, item: ITEM, identity: IDENTITY }).ok, false);
  assert.equal(ownershipGate({ access: { bypassOwnership: true }, item: ITEM, identity: IDENTITY }).ok, true);
  assert.equal(ownershipGate({ access: null, item: { assignee_agent: "atlas" }, identity: IDENTITY }).ok, true);
});

test("ownershipGate allows unassigned items only when the tool opts in", () => {
  const unassigned = { assignee_agent: null };
  assert.equal(ownershipGate({ access: null, item: unassigned, identity: IDENTITY, allowUnassigned: false }).ok, false);
  assert.equal(ownershipGate({ access: null, item: unassigned, identity: IDENTITY, allowUnassigned: true }).ok, true);
});
