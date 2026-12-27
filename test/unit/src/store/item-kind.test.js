import test from "node:test";
import assert from "node:assert/strict";
import { makeStore, seedHierarchy } from "./_helpers.js";
import { itemKindOf } from "../../../../src/store/item-kind.js";

test("itemKindOf returns the row kind and null for missing ids", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);

  assert.equal(itemKindOf(store.db, task.id), "task");
  assert.equal(itemKindOf(store.db, "no-such-item"), null);
});
