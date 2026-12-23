import { test } from "node:test";
import assert from "node:assert/strict";
import { fuzzyMatch, fuzzyFilter } from "../../../../../../../../plugins/server/tui/winch/src/core/fuzzy.ts";

test("fuzzyMatch scores exact/prefix/contiguous matches and rejects misses", () => {
  assert.equal(fuzzyMatch("", "anything").score, 0);
  assert.equal(fuzzyMatch("zzz", "abc"), null);
  const exact = fuzzyMatch("queues", "Queues");
  const prefix = fuzzyMatch("que", "Queues");
  const scattered = fuzzyMatch("qus", "Queues");
  assert.ok(exact.score > prefix.score);
  assert.ok(prefix.score > scattered.score);
  const filtered = fuzzyFilter("task", [{ title: "Task one" }, { title: "Other" }, { title: "a task" }], (x) => x.title);
  assert.equal(filtered.length, 2);
  assert.equal(filtered[0].item.title, "Task one");
});
