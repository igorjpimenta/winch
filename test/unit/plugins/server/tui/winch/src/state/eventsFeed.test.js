import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeEventRows, orderBufferedEvents, ingestEvent, resumeEvents, activeEventFilterChips, feedSinceForWindow } from "../../../../../../../../plugins/server/tui/winch/src/state/eventsFeed.ts";

test("mergeEventRows dedupes by id, orders ascending and caps at maxRows", () => {
  const rows = [{ id: 3, title: "c" }, { id: 1, title: "a" }];
  const merged = mergeEventRows(rows, [{ id: 2, title: "b" }, { id: 3, title: "c2" }, { bad: true }]);
  assert.deepEqual(merged.map((r) => [r.id, r.title]), [[1, "a"], [2, "b"], [3, "c2"]]);
  const capped = mergeEventRows([], Array.from({ length: 10 }, (_, i) => ({ id: i + 1 })), 3);
  assert.deepEqual(capped.map((r) => r.id), [8, 9, 10]);
});

test("pause buffer ordering, ingestion and resume apply events in id order", () => {
  assert.deepEqual(orderBufferedEvents([{ id: 5 }, { bad: 1 }, { id: 2 }]).map((e) => e.id), [2, 5]);
  let out = ingestEvent([{ id: 1 }], { id: 2 }, { paused: false });
  assert.deepEqual(out.rows.map((r) => r.id), [1, 2]);
  assert.equal(out.buffered, null);
  out = ingestEvent([{ id: 1 }], { id: 2 }, { paused: true });
  assert.equal(out.applied, false);
  assert.equal(out.buffered.id, 2);
  assert.deepEqual(out.rows.map((r) => r.id), [1]);
  const resumed = resumeEvents([{ id: 1 }], [{ id: 4 }, { id: 2 }, { id: 1 }]);
  assert.deepEqual(resumed.rows.map((r) => r.id), [1, 2, 4]);
  assert.deepEqual(resumed.applied.map((r) => r.id), [2, 4]);
});

test("active filter chips and feed window math", () => {
  const chips = activeEventFilterChips({ kindFilter: "task.*", itemFilter: "", actorFilter: "op", filter: "done" });
  assert.deepEqual(chips.map((c) => [c.field, c.value]), [["kindFilter", "task.*"], ["actorFilter", "op"], ["filter", "done"]]);
  assert.deepEqual(activeEventFilterChips(null), []);
  assert.equal(feedSinceForWindow(1000, 200), 800);
  assert.equal(feedSinceForWindow(50, 200), 0);
  assert.equal(feedSinceForWindow(0, 200), 0);
  assert.equal(feedSinceForWindow(Number.NaN, 200), 0);
});
