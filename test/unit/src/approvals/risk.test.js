import { test } from "node:test";
import assert from "node:assert/strict";
import { CAPABILITIES } from "../../../../src/capabilities/index.js";
import { classifyApprovalRisk } from "../../../../src/approvals/risk.js";

function classify(toolName, args, capabilities = CAPABILITIES) {
  return classifyApprovalRisk({ toolName, args, capabilities });
}

test("non-dry-run repo prune requires a human and records force flags", () => {
  assert.deepEqual(
    classify("backlog_capability_admin", { capability: "repo", verb: "prune", args: {} }),
    { level: "destructive", flags: ["prune"], requiresHuman: true },
  );
  assert.deepEqual(
    classify("backlog_capability_admin", { capability: "repo", verb: "prune", args: { dryRun: false, force: true } }),
    { level: "destructive", flags: ["prune", "force"], requiresHuman: true },
  );
  assert.equal(
    classify("backlog_capability_admin", { capability: "repo", verb: "prune", args: { dryRun: true, force: true } }).requiresHuman,
    false,
  );
  assert.deepEqual(
    classify("backlog_capability_admin", { capability: "repo", verb: "prune", args: { dryRun: true, force: true } }),
    { level: "reversible", flags: [], requiresHuman: false },
  );
});

test("force checkout and bind and backlog_drop require a human", () => {
  for (const [toolName, args, flags] of [
    ["backlog_capability_prepare", { capability: "repo", verb: "checkout", args: { force: true } }, ["checkout", "force"]],
    ["backlog_capability_bind", { capability: "repo", verb: "bind", args: { force: true, remote: "x" } }, ["bind", "force"]],
    ["backlog_drop", { id: "ITM-x" }, ["drop"]],
  ]) {
    assert.deepEqual(classify(toolName, args), {
      level: "destructive", flags, requiresHuman: true,
    });
  }
});

test("safe and reversible operations are not gated", () => {
  const safe = [
    ["backlog_update", { taskId: "T", heartbeat: true }],
    ["backlog_done", { taskId: "T" }],
    ["backlog_capability_prepare", { capability: "workspace", verb: "provision", args: {} }],
    ["backlog_capability_prepare", { capability: "repo", verb: "checkout", args: {} }],
    ["backlog_capability_bind", { capability: "repo", verb: "bind", args: { remote: "x" } }],
    ["backlog_capability_admin", { capability: "repo", verb: "remote_add", args: { remote: "x" } }],
    ["backlog_capability_read", { name: "repo", verb: "check", args: {} }],
  ];
  for (const [toolName, args] of safe) {
    assert.deepEqual(classify(toolName, args), { level: "reversible", flags: [], requiresHuman: false });
  }
  assert.deepEqual(classify("backlog_drop", null), {
    level: "destructive", flags: ["drop"], requiresHuman: true,
  });
});

test("unknown or unannotated capability verbs fail safe to human review", () => {
  const unclassified = { level: "destructive", flags: ["unclassified"], requiresHuman: true };
  assert.deepEqual(classify("backlog_capability_prepare", { capability: "repo", verb: "missing", args: {} }), unclassified);
  assert.deepEqual(classify("backlog_capability_prepare", { capability: "missing", verb: "checkout", args: {} }), unclassified);
  assert.deepEqual(classify("backlog_capability_prepare", { capability: "repo", verb: "checkout", args: {} }, null), unclassified);
  assert.deepEqual(classify("backlog_capability_admin", { capability: "repo", args: {} }), unclassified);

  const custom = {
    repo: {
      meta: {
        verbs: {
          legacy_delete: { args: { type: "object" } },
          annotated_delete: {
            risk: { humanReview: true, flags: ["delete"], flagArgs: ["force"] },
            args: { type: "object" },
          },
          safe_write: { risk: { humanReview: false }, args: { type: "object" } },
        },
      },
    },
  };
  assert.deepEqual(classify("backlog_capability_admin", { capability: "repo", verb: "legacy_delete", args: {} }, custom), unclassified);
  assert.deepEqual(classify("backlog_capability_admin", { capability: "repo", verb: "annotated_delete", args: { force: true } }, custom), {
    level: "destructive", flags: ["delete", "force"], requiresHuman: true,
  });
  assert.deepEqual(classify("backlog_capability_admin", { capability: "repo", verb: "safe_write", args: {} }, custom), {
    level: "reversible", flags: [], requiresHuman: false,
  });
});

test("every core capability verb declares a boolean risk.humanReview", () => {
  for (const [name, capability] of Object.entries(CAPABILITIES)) {
    for (const [verb, meta] of Object.entries(capability.meta.verbs ?? {})) {
      assert.equal(typeof meta.risk?.humanReview, "boolean", `${name}.${verb} must declare risk.humanReview`);
    }
  }
});
