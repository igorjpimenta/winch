import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseTagsInput,
  formatTagsInput,
  buildHitlResolveBody,
  buildResumeBody,
  validateAssignForm,
  buildAssignBody,
  buildWebhookTestBody,
  buildWebhookRevokeBody,
  validateCapabilityVerbForm,
  buildCapabilityVerbBody,
  actionBusyKey,
  actionRefreshScopes,
  actionTargetOf,
  describeActionResult,
} from "../../../../../../../../plugins/server/tui/winch/src/state/actions.ts";

test("tags parse trims, dedupes comma/newline entries and formats back", () => {
  assert.deepEqual(parseTagsInput(" review, docs ,review\nbuild "), ["review", "docs", "build"]);
  assert.deepEqual(parseTagsInput(["a", " b ", "a"]), ["a", "b"]);
  assert.deepEqual(parseTagsInput(""), []);
  assert.equal(formatTagsInput(["a", "b"]), "a, b");
  assert.equal(formatTagsInput(null), "");
});

test("HITL resolve and resume bodies omit blank note and trim ids", () => {
  assert.deepEqual(buildHitlResolveBody({ taskId: " T-1 ", note: "  " }), { taskId: "T-1" });
  assert.deepEqual(buildHitlResolveBody({ taskId: "T-1", note: " done " }), { taskId: "T-1", note: "done" });
  assert.deepEqual(buildResumeBody({ taskId: " T-2 " }), { taskId: "T-2" });
});

test("assign validation and body handle blank unassign, human mapping and harness requirement", () => {
  assert.equal(validateAssignForm({ id: "", agent: "builder", harness: "codex" }).errors.id, "task id is required");
  assert.equal(validateAssignForm({ id: "T-1", agent: "builder", harness: "" }).errors.harness, "harness is required for a non-human assignment");
  assert.equal(validateAssignForm({ id: "T-1", agent: "builder", harness: "codex" }).ok, true);
  assert.equal(validateAssignForm({ id: "T-1", agent: "human", harness: "" }).ok, true);
  assert.equal(validateAssignForm({ id: "T-1", agent: "", harness: "" }).ok, true);

  assert.deepEqual(buildAssignBody({ id: " T-1 ", agent: " builder ", harness: " codex ", tags: "a,b" }), { id: "T-1", agent: "builder", harness: "codex", tags: ["a", "b"] });
  assert.deepEqual(buildAssignBody({ id: "T-1", agent: "", harness: "ignored", tags: "" }), { id: "T-1", agent: null, tags: [] });
  const human = buildAssignBody({ id: "T-1", agent: "human", harness: "codex", tags: undefined });
  assert.deepEqual(human, { id: "T-1", agent: "human", harness: "human_in_the_loop" });
});

test("webhook bodies trim fields and only include present topic/harness", () => {
  assert.deepEqual(buildWebhookTestBody({ topic: " dispatch ", id: " W-1 ", harness: " codex " }), { topic: "dispatch", id: "W-1", harness: "codex" });
  assert.deepEqual(buildWebhookTestBody({ topic: "", id: "W-1", harness: "" }), { id: "W-1" });
  assert.deepEqual(buildWebhookRevokeBody({ topic: "dispatch", id: "W-1" }), { id: "W-1", topic: "dispatch" });
  assert.deepEqual(buildWebhookRevokeBody({ id: "W-1" }), { id: "W-1" });
});

test("capability verb validation and body require capability/verb and JSON object args", () => {
  assert.equal(validateCapabilityVerbForm({ capability: "", verb: "bind", args: "{}" }).errors.capability, "capability is required");
  assert.equal(validateCapabilityVerbForm({ capability: "repo", verb: "  ", args: "{}" }).errors.verb, "verb is required");
  assert.equal(validateCapabilityVerbForm({ capability: "repo", verb: "bind", args: "" }).ok, true);
  assert.equal(validateCapabilityVerbForm({ capability: "repo", verb: "bind", args: "   " }).ok, true);
  assert.equal(validateCapabilityVerbForm({ capability: "repo", verb: "bind", args: "[]" }).errors.args, "args must be a JSON object");
  assert.equal(validateCapabilityVerbForm({ capability: "repo", verb: "bind", args: "not json" }).errors.args, "args must be valid JSON");
  assert.equal(validateCapabilityVerbForm({ capability: "repo", verb: "bind", args: ["x"] }).errors.args, "args must be a JSON object");

  assert.deepEqual(
    buildCapabilityVerbBody({ capability: " repo ", verb: " bind ", itemId: " T-1 ", args: '{"remote":"/srv/repo"}' }),
    { capability: "repo", verb: "bind", itemId: "T-1", args: { remote: "/srv/repo" } },
  );
  assert.deepEqual(
    buildCapabilityVerbBody({ capability: "repo", verb: "remote_add", itemId: " ", args: "" }),
    { capability: "repo", verb: "remote_add", args: {} },
  );
  assert.deepEqual(
    buildCapabilityVerbBody({ capability: "repo", verb: "read", args: { path: "README.md" } }),
    { capability: "repo", verb: "read", args: { path: "README.md" } },
  );
});

test("busy keys, refresh scopes and targets are stable per action type", () => {
  assert.equal(actionBusyKey("assign", "T-1"), "assign:T-1");
  assert.equal(actionBusyKey("assign", { id: "T-1" }), "assign:T-1");
  assert.equal(actionBusyKey("webhook-test", { topic: "dispatch", id: "W-1" }), "webhook-test:dispatch/W-1");
  assert.equal(actionBusyKey("capability-verb", "repo.bind:T-1"), "capability-verb:repo.bind:T-1");
  assert.deepEqual(actionRefreshScopes("assign"), ["queues", "backlog", "activity"]);
  assert.deepEqual(actionRefreshScopes("webhook-test"), ["dispatch"]);
  assert.deepEqual(actionRefreshScopes("webhook-revoke"), ["dispatch"]);
  assert.deepEqual(actionRefreshScopes("capability-verb"), ["queues", "backlog", "dispatch", "activity"]);
  assert.equal(actionTargetOf("hitl-resolve", { id: "T-1" }), "T-1");
  assert.equal(actionTargetOf("webhook-revoke", { topic: "dispatch", id: "W-1" }), "dispatch/W-1");
  assert.equal(actionTargetOf("capability-verb", { capability: "repo", verb: "bind", itemId: "T-1" }), "repo.bind:T-1");
});

test("action results describe resets, assignments warnings, webhook failures and capability verbs", () => {
  const resolved = describeActionResult("hitl-resolve", { task: { id: "T-1", status: "done" }, doneTasks: [{ id: "T-1" }], freedParents: [{ id: "S-1", status: "ready" }] });
  assert.equal(resolved.kind, "success");
  assert.match(resolved.message, /Resolved T-1 \(1 task done, 1 parent freed\)/);
  const resumed = describeActionResult("resume", { task: { id: "T-2", status: "ready" } });
  assert.match(resumed.message, /Resumed gate T-2 → ready/);
  const unassigned = describeActionResult("assign", { task: { id: "T-1", status: "backlog", assigneeAgent: null } });
  assert.match(unassigned.message, /Unassigned T-1/);
  const noRoute = describeActionResult("assign", { task: { id: "T-1", assigneeAgent: "builder", assigneeHarness: "codex", tags: ["code"] }, warning: { code: "no_route", message: "no subscription" } });
  assert.equal(noRoute.kind, "warning");
  assert.equal(noRoute.warning.code, "no_route");
  assert.match(noRoute.message, /warning no_route/);
  assert.ok(noRoute.lines.some((l) => l.includes("tags [code]")));
  assert.ok(noRoute.lines.some((l) => l.includes("warning: no_route")));

  const failed = describeActionResult("webhook-test", { allOk: false, results: [{ ok: false, topic: "dispatch", id: "W-1", status: 500, error: "boom" }, { ok: false, topic: "dispatch", id: "W-2", error: "unreachable" }] });
  assert.equal(failed.kind, "warning");
  assert.equal(failed.failed.length, 2);
  assert.match(failed.message, /2 of 2 endpoint\(s\) failed/);
  assert.equal(describeActionResult("webhook-test", { allOk: true, results: [{ ok: true, id: "W-1", status: 200 }] }).kind, "success");
  assert.match(describeActionResult("webhook-revoke", { revoked: "dispatch/W-1" }).message, /Revoked dispatch\/W-1/);

  const capability = describeActionResult("capability-verb", { itemId: "T-1", bound: true, remote: "https://example.test/r.git" }, { capability: "repo", verb: "bind", itemId: "T-1" });
  assert.equal(capability.kind, "success");
  assert.match(capability.message, /repo\.bind completed · T-1/);
  assert.ok(capability.lines.includes("capability repo.bind"));
  assert.ok(capability.lines.includes("item T-1"));
  assert.ok(capability.lines.includes("bound: true"));
  assert.ok(capability.lines.includes("remote: https://example.test/r.git"));
});
