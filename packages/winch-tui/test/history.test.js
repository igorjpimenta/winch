import { test } from "node:test";
import assert from "node:assert/strict";
import { createHistory, reconcileRestoredSelection } from "../src/history.ts";

const snap = (n) => ({ view: "queues", subTab: "ready", selectionKey: `T-${n}`, selectionIndex: n, filters: { filter: "" }, scroll: 0 });

test("history pushes distinct snapshots, sync updates current without entry, back/forward traverse", () => {
  const h = createHistory(snap(0));
  assert.equal(h.size(), 1);
  assert.equal(h.back(), null);
  assert.equal(h.forward(), null);
  assert.equal(h.peekBack(), null);
  assert.equal(h.peekForward(), null);
  // pushing identical snapshot is a no-op
  assert.equal(h.push(snap(0)), false);
  assert.equal(h.size(), 1);
  // sync mutates current entry without adding
  h.sync(snap(1));
  assert.equal(h.size(), 1);
  assert.equal(h.current().selectionKey, "T-1");
  assert.equal(h.push(snap(2)), true);
  assert.equal(h.push(snap(3)), true);
  assert.equal(h.size(), 3);
  assert.equal(h.current().selectionKey, "T-3");
  const b1 = h.back();
  assert.equal(b1.selectionKey, "T-2");
  assert.equal(h.peekForward().selectionKey, "T-3");
  assert.equal(h.back().selectionKey, "T-1");
  assert.equal(h.canBack(), false);
  assert.equal(h.back(), null);
  assert.equal(h.forward().selectionKey, "T-2");
  // new push truncates forward
  assert.equal(h.push(snap(9)), true);
  assert.equal(h.canForward(), false);
  assert.equal(h.peekForward(), null);
  assert.deepEqual(h.entries().map((e) => e.selectionKey), ["T-1", "T-2", "T-9"]);
});

test("history caps entries at 50", () => {
  const h = createHistory(snap(0), { cap: 50 });
  for (let i = 1; i < 80; i++) h.push(snap(i));
  assert.equal(h.size(), 50);
  assert.equal(h.index(), 49);
  assert.equal(h.current().selectionKey, "T-79");
  const entries = h.entries();
  assert.equal(entries[0].selectionKey, "T-30");
  // can still walk back through the retained window
  for (let i = 0; i < 49; i++) assert.ok(h.back());
  assert.equal(h.back(), null);
  assert.equal(h.current().selectionKey, "T-30");
});

test("history snapshots are cloned on push/sync/current", () => {
  const h = createHistory(snap(0));
  const input = snap(1);
  h.push(input);
  input.selectionKey = "MUTATED";
  assert.equal(h.current().selectionKey, "T-1");
  const cur = h.current();
  cur.selectionKey = "MUTATED2";
  assert.equal(h.current().selectionKey, "T-1");
});

test("reconcileRestoredSelection selects exact key, falls back to nearest index, reports vanished", () => {
  assert.deepEqual(reconcileRestoredSelection(["A", "B", "C"], { selectionKey: "B", selectionIndex: 1 }), { key: "B", index: 1, vanished: false });
  assert.deepEqual(reconcileRestoredSelection(["A", "B", "C"], { selectionKey: "B", selectionIndex: 0 }), { key: "B", index: 1, vanished: false });
  assert.deepEqual(reconcileRestoredSelection(["A", "C", "D"], { selectionKey: "B", selectionIndex: 1 }), { key: "C", index: 1, vanished: true });
  assert.deepEqual(reconcileRestoredSelection(["A", "C"], { selectionKey: "B", selectionIndex: 9 }), { key: "C", index: 1, vanished: true });
  assert.deepEqual(reconcileRestoredSelection(["A", "C"], { selectionKey: null, selectionIndex: 1 }), { key: "C", index: 1, vanished: false });
  assert.deepEqual(reconcileRestoredSelection([], { selectionKey: "B", selectionIndex: 0 }), { key: null, index: -1, vanished: true });
  assert.deepEqual(reconcileRestoredSelection([], { selectionKey: null, selectionIndex: 0 }), { key: null, index: -1, vanished: false });
});
