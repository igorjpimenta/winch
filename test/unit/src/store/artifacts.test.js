import test from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { makeStore, seedHierarchy, tempDb, eventsFor } from "./_helpers.js";
import { createStore } from "../../../../src/store/index.js";
import { attachArtifact, inferArtifactKind } from "../../../../src/store/artifacts.js";

test("artifact.add requires a uri and returns the stored row", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);

  assert.throws(() => store.artifact.add({ itemId: task.id }), /artifact requires a uri/);
  assert.throws(() => store.artifact.add({ itemId: task.id, uri: "" }), /artifact requires a uri/);

  const row = store.artifact.add({
    itemId: task.id,
    kind: "pr",
    uri: "https://example.test/pr/1",
    sha256: "abc123",
    label: "PR one",
  });
  assert.ok(row.id);
  assert.equal(row.item_id, task.id);
  assert.equal(row.attempt_id, null);
  assert.equal(row.kind, "pr");
  assert.equal(row.uri, "https://example.test/pr/1");
  assert.equal(row.sha256, "abc123");
  assert.equal(row.label, "PR one");
});

test("artifact.add is idempotent on uri across items", (t) => {
  const store = makeStore(t);
  const { story, task } = seedHierarchy(store);
  const other = store.task.create({ storyId: story.id, title: "other" });

  const first = store.artifact.add({ itemId: task.id, uri: "https://example.test/same" });
  const second = store.artifact.add({ itemId: other.id, uri: "https://example.test/same", label: "ignored" });

  assert.equal(second.id, first.id);
  assert.equal(second.item_id, task.id);

  const count = store.db.prepare("SELECT COUNT(*) AS n FROM artifacts WHERE uri=?").get("https://example.test/same").n;
  assert.equal(count, 1);
  assert.equal(store.artifact.listFor(other.id).length, 0);
});

test("artifact.listFor excludes soft-deleted rows and orders by created_at", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);

  const a = store.artifact.add({ itemId: task.id, uri: "https://example.test/a" });
  const b = store.artifact.add({ itemId: task.id, uri: "https://example.test/b" });
  store.db.prepare("UPDATE artifacts SET created_at=? WHERE id=?").run(a.created_at + 100, a.id);
  store.db.prepare("UPDATE artifacts SET deleted_at=? WHERE id=?").run(1, b.id);

  const listed = store.artifact.listFor(task.id);
  assert.deepEqual(listed.map((r) => r.id), [a.id]);
});

test("inferArtifactKind recognizes GitHub pull request URLs only", () => {
  assert.equal(inferArtifactKind("https://github.com/org/repo/pull/42"), "pr");
  assert.equal(inferArtifactKind("https://github.com/org/repo/pull/42/files"), "pr");
  assert.equal(inferArtifactKind("https://example.test/pr/42"), "link");
  assert.equal(inferArtifactKind("https://github.com/org/repo/issues/42"), "link");
  assert.equal(inferArtifactKind(""), "link");
  assert.equal(inferArtifactKind(null), "link");
  assert.equal(inferArtifactKind(42), "link");
});

test("attachArtifact stores non-gated kinds without spawning a child", (t) => {
  const store = makeStore(t);
  const { story, task } = seedHierarchy(store);

  const row = attachArtifact(store, {
    itemId: task.id,
    kind: "link",
    uri: "https://example.test/doc",
    label: "doc",
  });

  assert.equal(row.uri, "https://example.test/doc");
  assert.equal(store.task.list({ storyId: story.id }).length, 1);
  assert.equal(store.dep.listOutgoing(task.id).length, 0);
  assert.equal(store.task.get(task.id).status, "ready");
});

function openHitlGate(store, uri) {
  const { story, task } = seedHierarchy(store);
  const row = attachArtifact(store, { itemId: task.id, kind: "pr", uri, label: "PR #7" });
  const child = store.item.byChild(story.id, `hitl:pr:${uri}`, 0);
  const edge = store.dep.get(task.id, child.id);
  const parent = store.task.get(task.id);
  const notes = eventsFor(store, task.id).map((e) => e.note ?? "");
  return { task, row, child, edge, parent, notes };
}

test("attachArtifact HITL opens one ready human gate child and blocks the parent", (t) => {
  const store = makeStore(t);
  const uri = "https://github.com/org/repo/pull/7";
  const { task, row, child, edge, parent, notes } = openHitlGate(store, uri);
  assert.equal(row.kind, "pr");
  assert.ok(child);
  assert.equal(child.kind, "task");
  assert.equal(child.status, "ready");
  assert.equal(child.assigned, "human");
  assert.equal(child.assignee_harness, "human_in_the_loop");
  assert.equal(child.execution_kind, "gate");
  assert.equal(child.title, "Review & merge: PR #7");
  assert.match(child.description, new RegExp(task.id));
  assert.match(child.description, new RegExp(uri));

  assert.ok(edge);
  assert.equal(edge.from_kind, "task");
  assert.equal(edge.to_kind, "task");

  assert.equal(parent.status, "blocked");
  assert.equal(parent.state_json.wait.kind, "deps");
  assert.equal(parent.state_json.wait.childId, child.id);

  assert.ok(notes.some((n) => n.startsWith(`dep: ${task.id} depends on HITL ${child.id}`)));
  assert.ok(notes.some((n) => n === `waiting on HITL child ${child.id}`));
});

test("attachArtifact HITL is idempotent per parent, kind and uri", (t) => {
  const store = makeStore(t);
  const { story, task } = seedHierarchy(store);
  const uri = "https://github.com/org/repo/pull/8";

  const first = attachArtifact(store, { itemId: task.id, kind: "pr", uri });
  const eventCount = eventsFor(store, task.id).length;
  const second = attachArtifact(store, { itemId: task.id, kind: "pr", uri });

  assert.equal(second.id, first.id);
  const children = store.task.list({ storyId: story.id });
  assert.equal(children.length, 2);
  assert.equal(store.dep.listOutgoing(task.id).length, 1);
  assert.equal(eventsFor(store, task.id).length, eventCount);
  assert.equal(store.task.get(task.id).status, "blocked");
});

test("attachArtifact HITL on a non-task item stores the artifact only", (t) => {
  const store = makeStore(t);
  const epic = store.epic.create({ title: "E", status: "in_progress" });
  const before = store.item.list({ kind: "task" }).length;

  const row = attachArtifact(store, { itemId: epic.id, kind: "release", uri: "release:1.0" });
  assert.equal(row.item_id, epic.id);
  assert.equal(store.item.list({ kind: "task" }).length, before);
});

test("attachArtifact respects an empty hitlArtifactKinds config", (t) => {
  const { dir, dbPath } = tempDb();
  const store = createStore({ dbPath, config: { hitlArtifactKinds: [] } });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const epic = store.epic.create({ title: "E", status: "in_progress" });
  const story = store.story.create({ epicId: epic.id, title: "S", status: "in_progress" });
  const task = store.task.create({
    storyId: story.id,
    title: "T",
    status: "ready",
    assigned: "agent-a",
    assigneeHarness: "system",
  });

  attachArtifact(store, { itemId: task.id, kind: "pr", uri: "https://github.com/org/repo/pull/9" });
  assert.equal(store.task.list({ storyId: story.id }).length, 1);
  assert.equal(store.task.get(task.id).status, "ready");
  assert.equal(store.dep.listOutgoing(task.id).length, 0);
});
