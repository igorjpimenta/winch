import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseCapabilitiesInput,
  formatCapabilitiesInput,
  buildHitlResolveBody,
  buildResumeBody,
  validateAssignForm,
  buildAssignBody,
  buildWebhookTestBody,
  buildWebhookRevokeBody,
  validateRepoPathField,
  validateMergeForm,
  buildMergeBody,
  validateReleaseForm,
  buildReleaseBody,
  actionBusyKey,
  actionRefreshScopes,
  actionTargetOf,
  describeActionResult,
} from "../src/actions.ts";

test("capabilities parse trims, dedupes comma/newline tags and formats back", () => {
  assert.deepEqual(parseCapabilitiesInput(" review, docs ,review\nbuild "), ["review", "docs", "build"]);
  assert.deepEqual(parseCapabilitiesInput(["a", " b ", "a"]), ["a", "b"]);
  assert.deepEqual(parseCapabilitiesInput(""), []);
  assert.equal(formatCapabilitiesInput(["a", "b"]), "a, b");
  assert.equal(formatCapabilitiesInput(null), "");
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

  assert.deepEqual(buildAssignBody({ id: " T-1 ", agent: " builder ", harness: " codex ", capabilities: "a,b" }), { id: "T-1", agent: "builder", harness: "codex", capabilities: ["a", "b"] });
  assert.deepEqual(buildAssignBody({ id: "T-1", agent: "", harness: "ignored", capabilities: "" }), { id: "T-1", agent: null, capabilities: [] });
  const human = buildAssignBody({ id: "T-1", agent: "human", harness: "codex", capabilities: undefined });
  assert.deepEqual(human, { id: "T-1", agent: "human", harness: "human_in_the_loop" });
});

test("webhook bodies trim fields and only include present topic/harness", () => {
  assert.deepEqual(buildWebhookTestBody({ topic: " dispatch ", id: " W-1 ", harness: " codex " }), { topic: "dispatch", id: "W-1", harness: "codex" });
  assert.deepEqual(buildWebhookTestBody({ topic: "", id: "W-1", harness: "" }), { id: "W-1" });
  assert.deepEqual(buildWebhookRevokeBody({ topic: "dispatch", id: "W-1" }), { id: "W-1", topic: "dispatch" });
  assert.deepEqual(buildWebhookRevokeBody({ id: "W-1" }), { id: "W-1" });
});

test("repo path validation rejects missing and relative, accepts absolute POSIX and Windows drives", () => {
  assert.match(validateRepoPathField(""), /required/);
  assert.match(validateRepoPathField("relative/path"), /absolute/);
  assert.equal(validateRepoPathField("/srv/repo"), null);
  assert.equal(validateRepoPathField("C:\\repo"), null);
  assert.equal(validateMergeForm({ repoPath: "/srv/repo" }).ok, true);
  assert.equal(validateMergeForm({ repoPath: "rel" }).ok, false);
  assert.deepEqual(buildMergeBody({ repoPath: " /srv/repo " }), { repoPath: "/srv/repo", dryRun: true });
  assert.deepEqual(buildMergeBody({ repoPath: "/srv/repo", dryRun: false }), { repoPath: "/srv/repo", dryRun: false });
  assert.equal(validateReleaseForm({ repoPath: "/srv/repo", epicId: "" }).errors.epicId, "epic is required");
  assert.equal(validateReleaseForm({ repoPath: "rel", epicId: "E-1" }).errors.repoPath, "repoPath must be an absolute path on the winch daemon host");
  assert.deepEqual(buildReleaseBody({ repoPath: "/srv/repo", epicId: " E-1 ", taskId: " T-1 ", version: " 1.0 ", base: "" }), { repoPath: "/srv/repo", epicId: "E-1", taskId: "T-1", version: "1.0" });
});

test("busy keys, refresh scopes and targets are stable per action type", () => {
  assert.equal(actionBusyKey("assign", "T-1"), "assign:T-1");
  assert.equal(actionBusyKey("assign", { id: "T-1" }), "assign:T-1");
  assert.equal(actionBusyKey("webhook-test", { topic: "dispatch", id: "W-1" }), "webhook-test:dispatch/W-1");
  assert.equal(actionBusyKey("merge-detect", "/srv/repo"), "merge-detect:/srv/repo");
  assert.deepEqual(actionRefreshScopes("assign"), ["queues", "backlog", "activity"]);
  assert.deepEqual(actionRefreshScopes("webhook-test"), ["dispatch"]);
  assert.deepEqual(actionRefreshScopes("webhook-revoke"), ["dispatch"]);
  assert.deepEqual(actionRefreshScopes("merge-detect"), ["queues", "backlog", "dispatch", "activity"]);
  assert.deepEqual(actionRefreshScopes("release-epic"), ["queues", "backlog", "dispatch", "activity"]);
  assert.equal(actionTargetOf("hitl-resolve", { id: "T-1" }), "T-1");
  assert.equal(actionTargetOf("webhook-revoke", { topic: "dispatch", id: "W-1" }), "dispatch/W-1");
  assert.equal(actionTargetOf("release-epic", { id: "T-1" }), "repo");
});

test("action results describe resets, assignments warnings, webhook failures and repo operations", () => {
  const resolved = describeActionResult("hitl-resolve", { task: { id: "T-1", status: "done" }, doneTasks: [{ id: "T-1" }], freedParents: [{ id: "S-1", status: "ready" }] });
  assert.equal(resolved.kind, "success");
  assert.match(resolved.message, /Resolved T-1 \(1 task done, 1 parent freed\)/);
  const resumed = describeActionResult("resume", { task: { id: "T-2", status: "ready" } });
  assert.match(resumed.message, /Resumed gate T-2 → ready/);
  const unassigned = describeActionResult("assign", { task: { id: "T-1", status: "backlog", assigneeAgent: null } });
  assert.match(unassigned.message, /Unassigned T-1/);
  const noRoute = describeActionResult("assign", { task: { id: "T-1", assigneeAgent: "builder", assigneeHarness: "codex", capabilities: ["code"] }, warning: { code: "no_route", message: "no subscription" } });
  assert.equal(noRoute.kind, "warning");
  assert.equal(noRoute.warning.code, "no_route");
  assert.match(noRoute.message, /warning no_route/);
  assert.ok(noRoute.lines.some((l) => l.includes("warning: no_route")));

  const failed = describeActionResult("webhook-test", { allOk: false, results: [{ ok: false, topic: "dispatch", id: "W-1", status: 500, error: "boom" }, { ok: false, topic: "dispatch", id: "W-2", error: "unreachable" }] });
  assert.equal(failed.kind, "warning");
  assert.equal(failed.failed.length, 2);
  assert.match(failed.message, /2 of 2 endpoint\(s\) failed/);
  assert.equal(describeActionResult("webhook-test", { allOk: true, results: [{ ok: true, id: "W-1", status: 200 }] }).kind, "success");
  assert.match(describeActionResult("webhook-revoke", { revoked: "dispatch/W-1" }).message, /Revoked dispatch\/W-1/);

  const preview = describeActionResult("merge-detect", { dryRun: true, repoPath: "/r", doneTasks: [{ id: "T-1" }], skipped: [{ id: "T-2" }], reopenedTasks: [], closedEpics: [], tagged: [] });
  assert.match(preview.message, /Merge preview: 1 mergeable, 1 skipped, 0 reopened/);
  const applied = describeActionResult("merge-detect", { dryRun: false, repoPath: "/r", doneTasks: [{ id: "T-1" }], skipped: [], reopenedTasks: [{ id: "T-3" }], closedEpics: [{ id: "E-1" }], tagged: [{ tag: "v1" }] });
  assert.match(applied.message, /Merge applied: 1 mergeable/);
  assert.ok(applied.lines.some((l) => l.includes("closedEpics: E-1")));
  const release = describeActionResult("release-epic", { epicId: "E-1", branch: "release/v1", prUrl: "https://example/pr/1", notesPath: "/tmp/notes.md" });
  assert.match(release.message, /Release epic E-1: release\/v1 · https:\/\/example\/pr\/1/);
});
