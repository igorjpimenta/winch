export function parseCapabilitiesInput(value) {
  const raw = Array.isArray(value) ? value : String(value ?? "").split(/[,\n]/);
  const out = [];
  for (const part of raw) {
    const tag = String(part).trim();
    if (tag && !out.includes(tag)) out.push(tag);
  }
  return out;
}

export function formatCapabilitiesInput(caps) {
  return Array.isArray(caps) ? caps.join(", ") : "";
}

export function buildHitlResolveBody(form) {
  const taskId = String(form?.taskId ?? "").trim();
  const note = String(form?.note ?? "").trim();
  return note ? { taskId, note } : { taskId };
}

export function buildResumeBody(form) {
  return { taskId: String(form?.taskId ?? "").trim() };
}

export function validateAssignForm(form) {
  const errors = {};
  const id = String(form?.id ?? "").trim();
  if (!id) errors.id = "task id is required";
  const agent = String(form?.agent ?? "").trim();
  const harness = String(form?.harness ?? "").trim();
  if (agent && agent !== "human" && !harness) errors.harness = "harness is required for a non-human assignment";
  return { ok: Object.keys(errors).length === 0, errors };
}

export function buildAssignBody(form) {
  const id = String(form?.id ?? "").trim();
  const agentRaw = String(form?.agent ?? "").trim();
  const agent = agentRaw ? agentRaw : null;
  const harness = String(form?.harness ?? "").trim();
  const capabilities = form?.capabilities === undefined ? undefined : parseCapabilitiesInput(form.capabilities);
  const body = { id, agent };
  if (agent && agent !== "human" && harness) body.harness = harness;
  else if (agent === "human") body.harness = "human_in_the_loop";
  if (capabilities !== undefined) body.capabilities = capabilities;
  return body;
}

export function buildWebhookTestBody(form) {
  const body = {};
  const topic = String(form?.topic ?? "").trim();
  const id = String(form?.id ?? "").trim();
  const harness = String(form?.harness ?? "").trim();
  if (topic) body.topic = topic;
  if (id) body.id = id;
  if (harness) body.harness = harness;
  return body;
}

export function buildWebhookRevokeBody(form) {
  const body = { id: String(form?.id ?? "").trim() };
  const topic = String(form?.topic ?? "").trim();
  if (topic) body.topic = topic;
  return body;
}

export function validateRepoPathField(repoPath) {
  const value = String(repoPath ?? "").trim();
  if (!value) return "repoPath is required (path on the winch daemon host)";
  if (!value.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(value)) return "repoPath must be an absolute path on the winch daemon host";
  return null;
}

export function validateMergeForm(form) {
  const errors = {};
  const repoError = validateRepoPathField(form?.repoPath);
  if (repoError) errors.repoPath = repoError;
  return { ok: Object.keys(errors).length === 0, errors };
}

export function buildMergeBody(form) {
  return { repoPath: String(form?.repoPath ?? "").trim(), dryRun: form?.dryRun !== false };
}

export function validateReleaseForm(form) {
  const errors = {};
  const repoError = validateRepoPathField(form?.repoPath);
  if (repoError) errors.repoPath = repoError;
  if (!String(form?.epicId ?? "").trim()) errors.epicId = "epic is required";
  return { ok: Object.keys(errors).length === 0, errors };
}

export function buildReleaseBody(form) {
  const body = {
    repoPath: String(form?.repoPath ?? "").trim(),
    epicId: String(form?.epicId ?? "").trim(),
  };
  const taskId = String(form?.taskId ?? "").trim();
  const version = String(form?.version ?? "").trim();
  const base = String(form?.base ?? "").trim();
  if (taskId) body.taskId = taskId;
  if (version) body.version = version;
  if (base) body.base = base;
  return body;
}

export function actionBusyKey(action, target) {
  let targetPart = "";
  if (target != null) {
    if (typeof target === "string") targetPart = target;
    else if (target.topic != null && target.id != null) targetPart = `${target.topic}/${target.id}`;
    else targetPart = String(target.id ?? target.repoPath ?? target.taskId ?? "");
  }
  return `${action}:${targetPart}`;
}

export function actionRefreshScopes(action) {
  if (action === "webhook-test" || action === "webhook-revoke") return ["dispatch"];
  if (action === "merge-detect" || action === "release-epic") return ["queues", "backlog", "dispatch", "activity"];
  return ["queues", "backlog", "activity"];
}

export function actionTargetOf(action, target) {
  if (!target) return null;
  switch (action) {
    case "hitl-resolve":
    case "resume":
      return String(target.id ?? target.taskId ?? "");
    case "assign":
      return String(target.id ?? "");
    case "webhook-test":
    case "webhook-revoke":
      return `${target.topic ?? "dispatch"}/${target.id ?? ""}`;
    case "merge-detect":
    case "release-epic":
      return "repo";
    default:
      return String(target.id ?? "");
  }
}

export function describeActionResult(action, result, context = {}) {
  const res = result ?? {};
  switch (action) {
    case "hitl-resolve": {
      const id = res.task?.id ?? context.taskId ?? "";
      const done = (res.doneTasks ?? []).length;
      const freed = (res.freedParents ?? []).length;
      return {
        kind: "success",
        message: `Resolved ${id} (${done} task${done === 1 ? "" : "s"} done, ${freed} parent${freed === 1 ? "" : "s"} freed)`,
        lines: [
          `task ${id} → ${res.task?.status ?? "done"}`,
          ...(res.doneTasks ?? []).map((t: any) => `done ${t.id ?? t}`),
          ...(res.freedParents ?? []).map((p: any) => `freed ${p.id ?? p}${p.status ? ` → ${p.status}` : ""}`),
        ].filter(Boolean),
        warning: null,
      };
    }
    case "resume": {
      const id = res.task?.id ?? context.taskId ?? "";
      return {
        kind: "success",
        message: `Resumed gate ${id}${res.task?.status ? ` → ${res.task.status}` : ""}`,
        lines: [`task ${id} → ${res.task?.status ?? "ready"}`],
        warning: null,
      };
    }
    case "assign": {
      const task = res.task ?? {};
      const id = task.id ?? context.id ?? "";
      if (!task.assigneeAgent) {
        return {
          kind: "success",
          message: `Unassigned ${id}${task.status ? ` → ${task.status}` : ""}`,
          lines: [`task ${id} → ${task.status ?? "backlog"}`],
          warning: null,
        };
      }
      const warning = res.warning ?? null;
      return {
        kind: warning ? "warning" : "success",
        message: `Assigned ${id} → ${task.assigneeAgent}@${task.assigneeHarness}${warning ? ` · warning ${warning.code ?? "no_route"}` : ""}`,
        lines: [
          `task ${id} → ${task.assigneeAgent}@${task.assigneeHarness}`,
          ...(task.capabilities?.length ? [`capabilities [${task.capabilities.join(", ")}]`] : []),
          ...(warning ? [`warning: ${warning.code ?? "warning"} — ${warning.message ?? "no dispatch route / harness subscription"}`] : []),
        ],
        warning,
      };
    }
    case "webhook-test": {
      const results = res.results ?? [];
      const failed = results.filter((r: any) => !r.ok);
      const allOk = res.allOk !== undefined ? Boolean(res.allOk) : failed.length === 0;
      return {
        kind: allOk ? "success" : "warning",
        message: allOk
          ? `Webhook test passed (${results.length}/${results.length})`
          : `Webhook test: ${failed.length} of ${results.length} endpoint(s) failed`,
        lines: results.map((r: any) => {
          const target = `${r.topic ?? "dispatch"}/${r.id ?? "?"}`;
          const detail = r.ok ? `HTTP ${r.status ?? 200}` : (r.status ? `HTTP ${r.status}` : "unreachable") + (r.error ? ` — ${r.error}` : r.body ? ` — ${String(r.body).slice(0, 120)}` : "");
          return `${r.ok ? "✓" : "×"} ${target} ${detail}`;
        }),
        warning: allOk ? null : { code: "webhook_failed", failed },
        results,
        failed,
      };
    }
    case "webhook-revoke":
      return {
        kind: "success",
        message: `Revoked ${res.revoked ?? context.target ?? "endpoint"}`,
        lines: [`revoked ${res.revoked ?? context.target ?? "endpoint"}`],
        warning: null,
      };
    case "merge-detect": {
      const dry = res.dryRun !== false;
      const done = res.doneTasks ?? [];
      const reopened = res.reopenedTasks ?? [];
      const closed = res.closedEpics ?? [];
      const tagged = res.tagged ?? [];
      const skipped = res.skipped ?? [];
      const prefix = dry ? "Merge preview" : "Merge applied";
      return {
        kind: "success",
        message: `${prefix}: ${done.length} mergeable, ${skipped.length} skipped, ${reopened.length} reopened`,
        lines: [
          `repo ${res.repoPath ?? context.repoPath ?? ""}`,
          `dryRun ${String(dry)}`,
          ...(done.length ? [`doneTasks: ${done.map((t: any) => t.id ?? t).join(", ")}`] : []),
          ...(reopened.length ? [`reopenedTasks: ${reopened.map((t: any) => t.id ?? t).join(", ")}`] : []),
          ...(closed.length ? [`closedEpics: ${closed.map((t: any) => t.id ?? t).join(", ")}`] : []),
          ...(tagged.length ? [`tagged: ${tagged.map((t: any) => t.tag ?? t.version ?? String(t)).join(", ")}`] : []),
          ...(skipped.length ? [`skipped: ${skipped.map((s: any) => s.id ?? s.reason ?? String(s)).join(", ")}`] : []),
        ],
        warning: null,
      };
    }
    case "release-epic":
      return {
        kind: "success",
        message: `Release epic ${res.epicId ?? context.epicId ?? ""}: ${res.branch ?? "branch"}${res.prUrl ? ` · ${res.prUrl}` : ""}`,
        lines: [
          `epic ${res.epicId ?? context.epicId ?? ""}`,
          `branch ${res.branch ?? "—"}`,
          `PR ${res.prUrl ?? "—"}`,
          ...(res.notesPath ? [`notes ${res.notesPath}`] : []),
        ],
        warning: null,
      };
    default:
      return {
        kind: "success",
        message: `${action} completed`,
        lines: [],
        warning: null,
      };
  }
}
