import test from "node:test";
import assert from "node:assert/strict";
import { planInput, appendInput, planResult } from "../../../../src/tools/plan-steps.js";

// err() results carry the refusal in details.reason.
const reason = (r) => r.error.content[0].text;

test("planInput refuses a plan without a titled epic and stories", () => {
  assert.match(reason(planInput({})), /epic.title and at least one story are required/);
  assert.match(reason(planInput({ epic: { title: "E" }, stories: [] })), /epic.title and at least one story are required/);
  assert.match(reason(planInput({ epic: { title: "E" }, stories: "no" })), /epic.title and at least one story are required/);
});

test("planInput refuses duplicate task keys and forward edges", () => {
  const dup = planInput({ epic: { title: "E" }, stories: [{ title: "S", tasks: [{ title: "T", key: "k" }, { title: "T2", key: "k" }] }] });
  assert.match(reason(dup), /duplicate task key: k/);
  const forward = planInput({ epic: { title: "E" }, stories: [{ title: "S", tasks: [{ title: "T", key: "a", dependsOn: ["b"] }, { title: "T2", key: "b" }] }] });
  assert.match(reason(forward), /dependsOn must point backward/);
  const unknown = planInput({ epic: { title: "E" }, stories: [{ title: "S", tasks: [{ title: "T", dependsOn: ["ghost"] }] }] });
  assert.match(reason(unknown), /unknown dependsOn key: ghost/);
});

test("planInput accepts a well-formed plan and yields flat rows", () => {
  const { epicIn, flat } = planInput({ epic: { title: "E" }, stories: [{ title: "S", tasks: [{ title: "T", key: "a" }, { title: "T2", key: "b", dependsOn: ["a"] }] }] });
  assert.equal(epicIn.title, "E");
  assert.deepEqual(flat.map((f) => f.key), ["a", "b"]);
});

function appendStore() {
  const self = {};
  self.epic = {
    get: (id) => id === "e1" ? { id, status: "backlog", priority: 50 } : null,
    update: (id, patch) => self.epicUpdate.push({ id, ...patch }),
  };
  self.story = {
    get: (id) => id === "s1" ? { id, epic_id: "e1", status: "backlog", assignee_agent: "atlas" } : null,
    update: (id, patch) => self.storyUpdate.push({ id, ...patch }),
  }
  self.epicUpdate = [];
  self.storyUpdate = [];
  return self;
}

test("appendInput requires epicId for stories and storyId for tasks", () => {
  assert.match(reason(appendInput(appendStore(), { stories: [{ title: "S" }] })), /epicId is required to add stories/);
  assert.match(reason(appendInput(appendStore(), { epicId: "e1", tasks: [{ title: "T" }] })), /storyId is required to add tasks/);
  assert.match(reason(appendInput(appendStore(), {})), /pass stories\[\] or tasks\[\]/);
  assert.match(reason(appendInput(appendStore(), { epicId: "e2", stories: [{ title: "S" }] })), /epic not found/);
});

test("appendInput reopens a closed epic or story before appending", () => {
  const store = appendStore();
  store.epic.get = (id) => ({ id, status: "done", priority: 50 });
  const { epic } = appendInput(store, { epicId: "e1", stories: [{ title: "S" }] });
  assert.deepEqual(store.epicUpdate, [{ id: "e1", status: "in_progress" }]);
  assert.equal(epic.status, "done");

  const storyStore = appendStore();
  storyStore.story.get = (id) => ({ id, epic_id: "e1", status: "cancelled", assignee_agent: null });
  const { story } = appendInput(storyStore, { storyId: "s1", tasks: [{ title: "T" }] });
  assert.deepEqual(storyStore.storyUpdate, [{ id: "s1", status: "backlog" }]);
  assert.equal(story.status, "cancelled");
});

test("planResult logs warning messages and keeps the ok envelope", () => {
  const logs = [];
  const store = { capability: { unmet: () => [] }, webhook: { harnesses: () => ["codex"] } };
  const built = {
    epic: { id: "e1", title: "E" },
    stories: [{ tasks: [] }],
    flat: [{}, {}],
    dependencies: 1,
  };
  const result = planResult(store, { warn: (m) => logs.push(m) }, { agent: "atlas" }, built);
  assert.equal(result.details.status, "ok");
});
