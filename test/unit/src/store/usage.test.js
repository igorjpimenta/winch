import { test } from "node:test";
import assert from "node:assert/strict";
import { makeStore } from "./_helpers.js";

function hierarchy(store) {
  const epic = store.epic.create({ title: "E" });
  const story = store.story.create({ epicId: epic.id, title: "S" });
  return { epic, story };
}

test("usage.record returns null without usage or item id and writes nothing", (t) => {
  const store = makeStore(t);
  const { epic } = hierarchy(store);

  assert.equal(store.usage.record({ harness: "h", agent: "a", session: "s", itemId: epic.id, usage: null }), null);
  assert.equal(store.usage.record({ harness: "h", agent: "a", session: "s", usage: { tokensIn: 1 } }), null);
  assert.equal(store.usage.record({ harness: "h", agent: "a", session: "s", itemId: "", usage: { tokensIn: 1 } }), null);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM usage_events").get().n, 0);
});

function seedRichAndMinimal(store, epic, story) {
  const id = store.usage.record({
    harness: "claude",
    agent: "atlas",
    session: "ext-1",
    itemId: epic.id,
    usage: { model: "m1", tokensIn: 100, tokensOut: 50, cacheRead: 20, costUsd: 0.25, toolCalls: 3 },
    turnRef: "turn-1",
    at: 1234,
  });
  const minimal = store.usage.record({
    harness: "h2",
    agent: "a2",
    session: "ext-2",
    itemId: story.id,
    usage: {},
  });
  return { id, minimal };
}

function assertRichRow(rows, id, epic) {
  const rich = rows.find((r) => r.id === id);
  assert.deepEqual(rich, {
    id,
    itemId: epic.id,
    itemKind: "epic",
    sessionId: null,
    attemptId: null,
    harness: "claude",
    agentId: "atlas",
    externalSessionId: "ext-1",
    model: "m1",
    tokensIn: 100,
    tokensOut: 50,
    cacheRead: 20,
    costUsd: 0.25,
    toolCalls: 3,
    source: "api",
    turnRef: "turn-1",
    at: 1234,
  });
}

function assertBareRow(rows, minimal) {
  const bare = rows.find((r) => r.id === minimal);
  assert.equal(bare.itemKind, "story");
  assert.equal(bare.model, null);
  assert.equal(bare.tokensIn, null);
  assert.equal(bare.tokensOut, null);
  assert.equal(bare.cacheRead, null);
  assert.equal(bare.costUsd, null);
  assert.equal(bare.toolCalls, null);
  assert.equal(bare.source, "api");
  assert.equal(bare.turnRef, null);
  assert.equal(bare.sessionId, null);
  assert.equal(bare.attemptId, null);
  assert.ok(bare.at > 0);
}

test("usage.record persists identity, metrics, source default, and mapped list fields", (t) => {
  const store = makeStore(t);
  const { epic, story } = hierarchy(store);
  const { id, minimal } = seedRichAndMinimal(store, epic, story);
  assert.equal(typeof id, "number");
  assert.ok(id > 0);
  assert.equal(typeof minimal, "number");

  const rows = store.usage.list();
  assert.equal(rows.length, 2);
  assertRichRow(rows, id, epic);
  assertBareRow(rows, minimal);
});

test("usage.record ignores duplicate turn references per identity triple", (t) => {
  const store = makeStore(t);
  const { epic } = hierarchy(store);
  const base = {
    harness: "h",
    agent: "a",
    session: "s",
    itemId: epic.id,
    usage: { tokensIn: 10 },
    turnRef: "t1",
    at: 100,
  };

  assert.ok(store.usage.record(base));
  assert.equal(store.usage.record(base), null);
  assert.ok(store.usage.record({ ...base, turnRef: "t2" }));
  assert.ok(store.usage.record({ ...base, session: "s2" }));
  assert.ok(store.usage.record({ ...base, harness: "h2" }));
  assert.ok(store.usage.record({ ...base, agent: "a2" }));
  const noRef = { ...base, turnRef: null };
  assert.ok(store.usage.record(noRef));
  assert.ok(store.usage.record(noRef));
  assert.equal(store.usage.list({ itemId: epic.id }).length, 7);
});

test("usage.record ignores rows rejected by the schema check", (t) => {
  const store = makeStore(t);
  const { epic } = hierarchy(store);

  assert.equal(
    store.usage.record({
      harness: "h", agent: "a", session: "s", itemId: epic.id, usage: { tokensIn: -1 },
    }),
    null,
  );
  assert.equal(store.usage.list().length, 0);
});

test("usage.list filters by item, harness, agent, session, and model", (t) => {
  const store = makeStore(t);
  const { epic, story } = hierarchy(store);
  const r1 = store.usage.record({
    harness: "h1", agent: "a1", session: "s1", itemId: epic.id,
    usage: { model: "m1" }, at: 100,
  });
  const r2 = store.usage.record({
    harness: "h2", agent: "a1", session: "s2", itemId: story.id,
    usage: { model: "m2" }, at: 200,
  });
  const r3 = store.usage.record({
    harness: "h1", agent: "a2", session: "s3", itemId: epic.id,
    usage: { model: "m1" }, at: 300,
  });

  assert.deepEqual(store.usage.list().map((r) => r.id), [r3, r2, r1]);
  assert.deepEqual(store.usage.list({ itemId: epic.id }).map((r) => r.id), [r3, r1]);
  assert.deepEqual(store.usage.list({ harness: "h1" }).map((r) => r.id), [r3, r1]);
  assert.deepEqual(store.usage.list({ agent: "a1" }).map((r) => r.id), [r2, r1]);
  assert.deepEqual(store.usage.list({ session: "s2" }).map((r) => r.id), [r2]);
  assert.deepEqual(store.usage.list({ model: "m1" }).map((r) => r.id), [r3, r1]);
  assert.deepEqual(store.usage.list({ itemId: epic.id, harness: "h1", agent: "a2" }).map((r) => r.id), [r3]);
});

function seedSummaryRows(store, epic, story) {
  store.usage.record({
    harness: "h1", agent: "a1", session: "s1", itemId: epic.id,
    usage: { tokensIn: 10, tokensOut: 5, cacheRead: 2, costUsd: 0.25, toolCalls: 1 }, at: 100,
  });
  store.usage.record({
    harness: "h1", agent: "a1", session: "s1", itemId: epic.id,
    usage: { tokensIn: 20, tokensOut: 7, cacheRead: 3, costUsd: 0.5, toolCalls: 2 }, at: 200,
  });
  store.usage.record({
    harness: "h2", agent: "a2", session: "s2", itemId: story.id,
    usage: { tokensIn: 5 }, at: 300,
  });
}

function assertScopedSummaries(store, epic, story) {
  const epicOnly = store.usage.summary({ itemId: epic.id });
  assert.equal(epicOnly.calls, 2);
  assert.equal(epicOnly.tokens_in, 30);
  assert.equal(epicOnly.tokens_out, 12);
  assert.equal(epicOnly.cache_read, 5);
  assert.equal(epicOnly.cost_usd, 0.75);
  assert.equal(epicOnly.tool_calls, 3);

  const since = store.usage.summary({ since: 200 });
  assert.equal(since.calls, 2);
  assert.equal(since.tokens_in, 25);

  const storyOnly = store.usage.summary({ itemId: story.id });
  assert.equal(storyOnly.calls, 1);
  assert.equal(storyOnly.tokens_in, 5);
  assert.equal(storyOnly.tokens_out, 0);
  assert.equal(storyOnly.cache_read, 0);
  assert.equal(storyOnly.cost_usd, 0);
  assert.equal(storyOnly.tool_calls, 0);
}

test("usage.summary aggregates filtered metrics and zeroes empty sums", (t) => {
  const store = makeStore(t);
  const { epic, story } = hierarchy(store);

  const empty = store.usage.summary();
  assert.deepEqual(empty, {
    calls: 0, tokens_in: 0, tokens_out: 0, cache_read: 0, cost_usd: 0, tool_calls: 0,
  });

  seedSummaryRows(store, epic, story);

  const all = store.usage.summary();
  assert.equal(all.calls, 3);
  assert.equal(all.tokens_in, 35);
  assert.equal(all.tokens_out, 12);
  assert.equal(all.cache_read, 5);
  assert.equal(all.cost_usd, 0.75);
  assert.equal(all.tool_calls, 3);

  assertScopedSummaries(store, epic, story);
});
