export function parseTagsInput(value) {
  const raw = Array.isArray(value) ? value : String(value ?? "").split(/[,\n]/);
  const out = [];
  for (const part of raw) {
    const tag = String(part).trim();
    if (tag && !out.includes(tag)) out.push(tag);
  }
  return out;
}

export function formatTagsInput(tags) {
  return Array.isArray(tags) ? tags.join(", ") : "";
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
  const tags = form?.tags === undefined ? undefined : parseTagsInput(form.tags);
  const body = { id, agent };
  if (agent && agent !== "human" && harness) body.harness = harness;
  else if (agent === "human") body.harness = "human_in_the_loop";
  if (tags !== undefined) body.tags = tags;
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

export function validateCapabilityVerbForm(form) {
  const errors = {};
  const capability = String(form?.capability ?? "").trim();
  const verb = String(form?.verb ?? "").trim();
  if (!capability) errors.capability = "capability is required";
  if (!verb) errors.verb = "verb is required";
  const rawArgs = form?.args;
  if (typeof rawArgs === "string") {
    const text = rawArgs.trim();
    if (text) {
      try {
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          errors.args = "args must be a JSON object";
        }
      } catch {
        errors.args = "args must be valid JSON";
      }
    }
  } else if (rawArgs !== undefined && rawArgs !== null && (typeof rawArgs !== "object" || Array.isArray(rawArgs))) {
    errors.args = "args must be a JSON object";
  }
  return { ok: Object.keys(errors).length === 0, errors };
}

export function buildCapabilityVerbBody(form) {
  const capability = String(form?.capability ?? "").trim();
  const verb = String(form?.verb ?? "").trim();
  const itemId = String(form?.itemId ?? "").trim();
  const rawArgs = form?.args;
  let args = {};
  if (typeof rawArgs === "string") {
    const text = rawArgs.trim();
    if (text) args = JSON.parse(text);
  } else if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
    args = rawArgs;
  }
  const body = { capability, verb, args };
  if (itemId) body.itemId = itemId;
  return body;
}

export function actionBusyKey(action, target) {
  let targetPart = "";
  if (target != null) {
    if (typeof target === "string") targetPart = target;
    else if (target.topic != null && target.id != null) targetPart = `${target.topic}/${target.id}`;
    else targetPart = String(target.id ?? target.taskId ?? "");
  }
  return `${action}:${targetPart}`;
}

export function actionRefreshScopes(action) {
  if (action === "webhook-test" || action === "webhook-revoke") return ["dispatch"];
  if (action === "capability-verb") return ["queues", "backlog", "dispatch", "activity"];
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
    case "capability-verb":
      return `${target.capability ?? "capability"}.${target.verb ?? "verb"}${target.itemId ? `:${target.itemId}` : ""}`;
    default:
      return String(target.id ?? "");
  }
}

function payloadLines(value, limit = 12) {
  if (value == null) return [];
  if (typeof value !== "object") return [String(value)];
  if (Array.isArray(value)) {
    const json = JSON.stringify(value);
    return [`[${value.length} item${value.length === 1 ? "" : "s"}] ${json.length > 200 ? `${json.slice(0, 199)}…` : json}`];
  }
  const out = [];
  for (const [key, sub] of Object.entries(value)) {
    if (out.length >= limit) {
      out.push("…");
      break;
    }
    const text = sub && typeof sub === "object" ? JSON.stringify(sub) : String(sub);
    out.push(`${key}: ${text.length > 200 ? `${text.slice(0, 199)}…` : text}`);
  }
  return out;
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
          ...(task.tags?.length ? [`tags [${task.tags.join(", ")}]`] : []),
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
    case "capability-verb": {
      const capability = context.capability ?? "";
      const verb = context.verb ?? "";
      const itemId = context.itemId ?? (res.itemId ?? "");
      return {
        kind: "success",
        message: `${capability}.${verb} completed${itemId ? ` · ${itemId}` : ""}`,
        lines: [
          `capability ${capability}${verb ? `.${verb}` : ""}`,
          ...(itemId ? [`item ${itemId}`] : []),
          ...payloadLines(res),
        ],
        warning: null,
      };
    }
    default:
      return {
        kind: "success",
        message: `${action} completed`,
        lines: [],
        warning: null,
      };
  }
}
