import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { closeHitlAndFreeParents, isHitlChild, collectPRsAsync, applyMergeOutcomesAsync } from "../merges.js";
import { shipReleaseAsync } from "../release.js";
import { HUMAN_AGENT, HUMAN_HARNESS, resolveAssignmentPair } from "../reserved.js";
import { noRouteWarning } from "../tools/shared.js";
import { defaultAsyncExec } from "../merges.js";
import { appendAuditRecord, buildAuditRecord } from "./audit.js";
import { operatorError } from "./errors.js";

const TERMINAL = new Set(["done", "cancelled"]);
export const ACTION_NAMES = [
  "hitl-resolve",
  "resume",
  "assign",
  "webhook-test",
  "webhook-revoke",
  "merge-detect",
  "release-epic",
];

function requireString(value, name, { allowEmpty = false } = {}) {
  if (typeof value !== "string") {
    throw operatorError(400, "invalid_args", `${name} must be a string`);
  }
  const trimmed = value.trim();
  if (!allowEmpty && trimmed === "") {
    throw operatorError(400, "invalid_args", `${name} must be non-empty`);
  }
  return allowEmpty ? value : trimmed;
}

function optionalString(value, name) {
  if (value == null) return null;
  if (typeof value !== "string") throw operatorError(400, "invalid_args", `${name} must be a string`);
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function parseCapabilities(value) {
  if (value === undefined) return { provided: false, value: undefined };
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) {
    throw operatorError(400, "invalid_args", "capabilities must be an array of strings");
  }
  const caps = [];
  for (const raw of value) {
    const tag = raw.trim();
    if (tag && !caps.includes(tag)) caps.push(tag);
  }
  return { provided: true, value: caps };
}

export function resolveHitl(store, { taskId, note = null, actor = "operator", allowTerminal = false } = {}) {
  if (typeof taskId !== "string" || taskId.trim() === "") {
    throw operatorError(400, "invalid_args", "taskId is required");
  }
  const id = taskId.trim();
  const task = store.task.get(id);
  if (!task) throw operatorError(404, "not_found", `task not found: ${id}`);
  if (!isHitlChild(task)) {
    throw operatorError(
      409,
      "refused",
      `${id} is not a HITL child (assignee ${task.assignee_agent ?? "none"}) — only human-assigned review children resolve here`,
    );
  }
  if (TERMINAL.has(task.status)) {
    if (allowTerminal) {
      return {
        ok: true,
        task: { id: task.id, status: task.status },
        doneTasks: [],
        alreadyResolved: true,
      };
    }
    throw operatorError(409, "refused", `${id} is already ${task.status}`);
  }
  const resolution = note == null || note === "" ? "resolved by operator" : String(note);
  const out = closeHitlAndFreeParents(store, task.id, {
    actor,
    resultSummary: resolution,
    note: `hitl resolved: ${resolution}`,
  });
  return {
    ok: true,
    task: { id: task.id, status: store.task.get(task.id)?.status },
    doneTasks: out.doneTasks,
    freedParents: out.resumed,
  };
}

export async function webhookTest(store, { topic = "dispatch", harness = null, id = null, fetchImpl = fetch } = {}) {
  const t = (topic ?? "dispatch").trim() || "dispatch";
  const targetId = typeof id === "string" ? id.trim() || null : null;
  const rows = store.webhook.list({ topic: t, harness })
    .filter((r) => !targetId || r.id === targetId);
  if (!rows.length) {
    throw operatorError(409, "refused", `no webhook endpoint for ${t}${targetId ? `/${targetId}` : ""}`);
  }
  return Promise.all(rows.map(async (row) => {
    const timeoutMs = row.timeoutMs ?? store.config.webhookTimeoutMs ?? 3000;
    try {
      const res = await fetchImpl(row.url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${row.bearer}` },
        body: JSON.stringify({
          type: "ping",
          topic: row.topic,
          id: row.id,
          harness: row.harness,
          executorId: row.executorId,
          at: Date.now(),
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text().catch(() => "");
      return {
        topic: row.topic,
        id: row.id,
        harness: row.harness,
        executorId: row.executorId,
        url: row.url,
        ok: res.ok,
        status: res.status,
        body: text.slice(0, 500),
      };
    } catch (err) {
      return {
        topic: row.topic,
        id: row.id,
        harness: row.harness,
        executorId: row.executorId,
        url: row.url,
        ok: false,
        status: 0,
        error: String(err?.message ?? err),
      };
    }
  }));
}

export function webhookRevoke(store, { topic = "dispatch", id = null } = {}) {
  const t = typeof topic === "string" && topic.trim() ? topic.trim() : "dispatch";
  if (typeof id !== "string" || id.trim() === "") {
    throw operatorError(400, "invalid_args", "id is required");
  }
  const targetId = id.trim();
  const removed = store.webhook.remove({ topic: t, id: targetId });
  if (!removed) throw operatorError(409, "refused", `no webhook endpoint for ${t}/${targetId}`);
  return { revoked: `${t}/${targetId}` };
}

export async function validateRepoPath(repoPath, { exec = defaultAsyncExec } = {}) {
  if (typeof repoPath !== "string" || repoPath.trim() === "") {
    throw operatorError(400, "invalid_repo_path", "repoPath is required");
  }
  if (!path.isAbsolute(repoPath)) {
    throw operatorError(400, "invalid_repo_path", `repoPath must be absolute: ${repoPath}`);
  }
  let canonical;
  try {
    canonical = await fs.realpath(repoPath);
    const stat = await fs.stat(canonical);
    if (!stat.isDirectory()) throw new Error("not a directory");
  } catch {
    throw operatorError(400, "invalid_repo_path", `repoPath does not exist or is not a directory: ${repoPath}`);
  }
  try {
    const top = String(await exec("git", ["rev-parse", "--show-toplevel"], { cwd: canonical, encoding: "utf8" })).trim();
    if (!top) throw new Error("empty git toplevel");
    const topCanonical = await fs.realpath(top);
    if (topCanonical !== canonical) {
      throw operatorError(400, "invalid_repo_path", `repoPath is not the git worktree root: ${canonical}`);
    }
  } catch (err) {
    if (err?.code === "invalid_repo_path") throw err;
    throw operatorError(400, "invalid_repo_path", `repoPath is not a git worktree root: ${repoPath}`);
  }
  return canonical;
}

function summarize(action, result) {
  switch (action) {
    case "hitl-resolve":
      return {
        taskId: result?.task?.id ?? null,
        status: result?.task?.status ?? null,
        doneTasks: result?.doneTasks ?? [],
        freedParents: result?.freedParents ?? [],
      };
    case "resume":
      return { taskId: result?.task?.id ?? null, status: result?.task?.status ?? null };
    case "assign":
      return {
        taskId: result?.task?.id ?? null,
        status: result?.task?.status ?? null,
        assigneeAgent: result?.task?.assigneeAgent ?? null,
        assigneeHarness: result?.task?.assigneeHarness ?? null,
        warning: result?.warning?.code ?? null,
      };
    case "webhook-test":
      return {
        allOk: Boolean(result?.allOk),
        results: (result?.results ?? []).map((r) => ({ topic: r.topic, id: r.id, ok: r.ok, status: r.status })),
      };
    case "webhook-revoke":
      return { revoked: result?.revoked ?? null };
    case "merge-detect":
      return {
        dryRun: Boolean(result?.dryRun),
        doneTasks: result?.doneTasks ?? [],
        reopenedTasks: result?.reopenedTasks ?? [],
        closedEpics: result?.closedEpics ?? [],
        tagged: result?.tagged ?? [],
        skipped: result?.skipped ?? [],
      };
    case "release-epic":
      return { prUrl: result?.prUrl ?? null, branch: result?.branch ?? null, epicId: result?.epicId ?? null };
    default:
      return null;
  }
}

function taskResult(row) {
  if (!row) return null;
  return {
    id: row.id,
    status: row.status,
    assigned: row.assignee_agent ?? null,
    assigneeAgent: row.assignee_agent ?? null,
    assigneeHarness: row.assignee_harness ?? null,
    capabilities: row.capabilities ?? [],
  };
}

function normalizeError(err) {
  if (err?.name === "OperatorError") return err;
  return operatorError(500, "internal_error", `operator action failed: ${err?.message ?? err}`);
}

export function recordActionAuditFailure({
  store,
  logger,
  env = process.env,
  action,
  requestId,
  actor = null,
  agent = null,
  session = null,
  args = null,
  target = null,
  status = 500,
  code = "internal_error",
  message = null,
  durationMs = 0,
}) {
  try {
    appendAuditRecord({
      store,
      env,
      record: buildAuditRecord({
        requestId,
        phase: "result",
        actor,
        agent,
        session,
        action,
        target,
        args,
        status,
        code,
        durationMs,
        summary: message ? { message } : null,
      }),
    });
  } catch (err) {
    logger?.error?.(`winch: operator audit result write failed: ${err?.message ?? err}`);
  }
}

export function createOperatorActions({
  store,
  logger,
  env = process.env,
  exec = defaultAsyncExec,
  fetchImpl = fetch,
} = {}) {
  const repoLocks = new Map();

  async function prepare(action, body, ctx) {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw operatorError(400, "invalid_args", "body must be a JSON object");
    }
    switch (action) {
      case "hitl-resolve": {
        const taskId = requireString(body.taskId, "taskId");
        const note = body.note == null ? null : requireString(body.note, "note", { allowEmpty: true });
        const task = store.task.get(taskId);
        if (!task) throw operatorError(404, "not_found", `task not found: ${taskId}`);
        if (!isHitlChild(task)) {
          throw operatorError(409, "refused", `${taskId} is not a HITL child`);
        }
        if (TERMINAL.has(task.status)) {
          throw operatorError(409, "refused", `${taskId} is already ${task.status}`);
        }
        return {
          target: taskId,
          auditArgs: { taskId, note },
          execute: async () => resolveHitl(store, { taskId, note, actor: ctx.actor }),
        };
      }
      case "resume": {
        const taskId = requireString(body.taskId, "taskId");
        const task = store.task.get(taskId);
        if (!task) throw operatorError(404, "not_found", `task not found: ${taskId}`);
        if (task.status !== "blocked") {
          throw operatorError(409, "refused", `not resumable: ${taskId} is ${task.status}`);
        }
        return {
          target: taskId,
          auditArgs: { taskId },
          execute: async () => {
            const updated = store.task.resumeGate({ id: taskId, actor: ctx.actor });
            if (!updated) throw operatorError(409, "refused", `not resumable: ${taskId}`);
            return { task: taskResult(updated), resumed: true };
          },
        };
      }
      case "assign": {
        const id = requireString(body.id, "id");
        if (!Object.hasOwn(body, "agent")) {
          throw operatorError(400, "invalid_args", "agent is required (null or blank unassigns)");
        }
        let agent = null;
        if (body.agent != null) {
          if (typeof body.agent !== "string") {
            throw operatorError(400, "invalid_args", "agent must be a string or null");
          }
          const trimmed = body.agent.trim();
          agent = trimmed === "" ? null : trimmed;
        }
        const harness = optionalString(body.harness, "harness");
        const caps = parseCapabilities(body.capabilities);
        const item = store.item.get(id);
        if (!item) throw operatorError(404, "not_found", `item not found: ${id}`);
        if (item.kind !== "task") {
          throw operatorError(409, "refused", `assign is task-only in v1; ${id} is a ${item.kind}`);
        }
        if (item.status === "in_progress") {
          throw operatorError(409, "refused", `${id} is in_progress; wait for release before reassigning`);
        }
        let targetHarness = null;
        if (agent === HUMAN_AGENT) {
          targetHarness = HUMAN_HARNESS;
        } else if (agent != null) {
          if (!harness) {
            throw operatorError(400, "invalid_args", "harness is required for a non-human assignment");
          }
          try {
            const pair = resolveAssignmentPair(agent, harness);
            targetHarness = pair.harness;
          } catch (err) {
            throw operatorError(400, "invalid_args", String(err?.message ?? err));
          }
        }
        const auditArgs = {
          id,
          agent,
          harness: targetHarness,
          ...(caps.provided ? { capabilities: caps.value } : {}),
        };
        return {
          target: id,
          auditArgs,
          execute: async () => {
            let updated;
            try {
              updated = store.task.assign({
                id,
                agentId: agent,
                harness: targetHarness,
                actor: ctx.actor,
                ...(caps.provided ? { capabilities: caps.value } : {}),
              });
            } catch (err) {
              if (/in_progress|assignment requires a harness|reserved assignment/.test(String(err?.message ?? err))) {
                throw operatorError(409, "refused", String(err?.message ?? err));
              }
              throw err;
            }
            const warning = updated.status === "ready" ? noRouteWarning(store, updated.assignee_harness) : null;
            return { task: taskResult(updated), warning: warning ?? null };
          },
        };
      }
      case "webhook-test": {
        const topic = body.topic == null ? "dispatch" : requireString(body.topic, "topic");
        const harness = optionalString(body.harness, "harness");
        const id = optionalString(body.id, "id");
        const match = store.webhook.list({ topic, harness }).filter((r) => !id || r.id === id);
        if (!match.length) {
          throw operatorError(409, "refused", `no webhook endpoint for ${topic}${id ? `/${id}` : ""}`);
        }
        const auditArgs = { topic, harness, id };
        return {
          target: `${topic}${id ? `/${id}` : ""}`,
          auditArgs,
          execute: async () => {
            const results = await webhookTest(store, { topic, harness, id, fetchImpl });
            return { ok: true, allOk: results.every((r) => r.ok), results };
          },
        };
      }
      case "webhook-revoke": {
        const topic = body.topic == null ? "dispatch" : requireString(body.topic, "topic");
        const id = requireString(body.id, "id");
        if (!store.webhook.get({ topic, id })) {
          throw operatorError(409, "refused", `no webhook endpoint for ${topic}/${id}`);
        }
        return {
          target: `${topic}/${id}`,
          auditArgs: { topic, id },
          execute: async () => webhookRevoke(store, { topic, id }),
        };
      }
      case "merge-detect": {
        if (body.dryRun !== undefined && typeof body.dryRun !== "boolean") {
          throw operatorError(400, "invalid_args", "dryRun must be a boolean");
        }
        const dryRun = body.dryRun === true;
        const canonical = await validateRepoPath(body.repoPath, { exec });
        const existing = repoLocks.get(canonical);
        if (existing) {
          throw operatorError(
            409,
            "action_in_progress",
            `repo action already in progress for ${canonical}: ${existing.action}`,
            { currentAction: existing.action },
          );
        }
        const lock = { action: "merge-detect", requestId: ctx.requestId };
        repoLocks.set(canonical, lock);
        return {
          target: canonical,
          auditArgs: { repoPath: canonical, dryRun },
          cleanup: () => {
            if (repoLocks.get(canonical) === lock) repoLocks.delete(canonical);
          },
          execute: async () => {
            try {
              const prs = await collectPRsAsync({ exec, cwd: canonical });
              const summary = await applyMergeOutcomesAsync(store, prs, { exec, cwd: canonical, dryRun });
              return { ...summary, dryRun, repoPath: canonical };
            } catch (err) {
              if (err?.name === "OperatorError") throw err;
              throw operatorError(502, "external_tool_failed", `merge-detect failed: ${err?.message ?? err}`);
            }
          },
        };
      }
      case "release-epic": {
        const epicId = requireString(body.epicId, "epicId");
        const taskId = optionalString(body.taskId, "taskId");
        const version = optionalString(body.version, "version");
        const base = body.base == null ? "main" : requireString(body.base, "base");
        const canonical = await validateRepoPath(body.repoPath, { exec });
        const epic = store.epic.get(epicId);
        if (!epic) throw operatorError(404, "not_found", `epic not found: ${epicId}`);
        const existing = repoLocks.get(canonical);
        if (existing) {
          throw operatorError(
            409,
            "action_in_progress",
            `repo action already in progress for ${canonical}: ${existing.action}`,
            { currentAction: existing.action },
          );
        }
        const lock = { action: "release-epic", requestId: ctx.requestId };
        repoLocks.set(canonical, lock);
        return {
          target: canonical,
          auditArgs: { repoPath: canonical, epicId, taskId, version, base },
          cleanup: () => {
            if (repoLocks.get(canonical) === lock) repoLocks.delete(canonical);
          },
          execute: async () => {
            try {
              const out = await shipReleaseAsync(store, {
                epicId,
                taskId,
                version,
                base,
                cwd: canonical,
                exec,
              });
              return { prUrl: out.prUrl, branch: out.branch, notesPath: out.notesPath, epicId };
            } catch (err) {
              if (err?.name === "OperatorError") throw err;
              if (/epic not found/.test(String(err?.message ?? err))) {
                throw operatorError(404, "not_found", String(err?.message ?? err));
              }
              throw operatorError(502, "external_tool_failed", `release-epic failed: ${err?.message ?? err}`);
            }
          },
        };
      }
      default:
        throw operatorError(404, "not_found", `unknown operator action: ${action}`);
    }
  }

  async function run(action, body, ctx = {}) {
    const requestId = ctx.requestId ?? randomUUID();
    const startedAt = Date.now();
    const callCtx = { ...ctx, requestId };
    const base = {
      requestId,
      actor: callCtx.actor ?? null,
      agent: callCtx.agent ?? null,
      session: callCtx.session ?? null,
      action,
      args: body ?? null,
    };
    let prepared;
    try {
      prepared = await prepare(action, body, callCtx);
    } catch (err) {
      const e = normalizeError(err);
      recordActionAuditFailure({
        store,
        logger,
        env,
        action,
        requestId,
        actor: callCtx.actor ?? null,
        agent: callCtx.agent ?? null,
        session: callCtx.session ?? null,
        args: body ?? null,
        status: e.status,
        code: e.code,
        message: e.message,
        durationMs: Date.now() - startedAt,
      });
      e.audited = true;
      throw e;
    }

    try {
      appendAuditRecord({
        store,
        env,
        record: buildAuditRecord({
          ...base,
          phase: "start",
          target: prepared.target ?? null,
          args: prepared.auditArgs ?? body ?? null,
        }),
      });
    } catch (err) {
      logger?.error?.(`winch: operator audit start write failed: ${err?.message ?? err}`);
      prepared.cleanup?.();
      recordActionAuditFailure({
        store,
        logger,
        env,
        action,
        requestId,
        actor: callCtx.actor ?? null,
        agent: callCtx.agent ?? null,
        session: callCtx.session ?? null,
        args: prepared.auditArgs ?? body ?? null,
        target: prepared.target ?? null,
        status: 503,
        code: "audit_unavailable",
        message: "operator audit log is unavailable",
        durationMs: Date.now() - startedAt,
      });
      const e = operatorError(503, "audit_unavailable", "operator audit log is unavailable");
      e.audited = true;
      throw e;
    }

    let result;
    try {
      result = await prepared.execute();
    } catch (err) {
      if (err?.audited) throw err;
      const e = normalizeError(err);
      try {
        appendAuditRecord({
          store,
          env,
          record: buildAuditRecord({
            ...base,
            phase: "result",
            target: prepared.target ?? null,
            args: prepared.auditArgs ?? body ?? null,
            status: e.status,
            code: e.code,
            durationMs: Date.now() - startedAt,
            summary: { message: e.message },
          }),
        });
      } catch (appendErr) {
        logger?.error?.(`winch: operator audit result write failed: ${appendErr?.message ?? appendErr}`);
        const wrapped = operatorError(500, "internal_error", "operator audit result could not be written", {
          outcome: { status: e.status, code: e.code, message: e.message },
        });
        wrapped.audited = true;
        throw wrapped;
      }
      e.audited = true;
      throw e;
    } finally {
      prepared.cleanup?.();
    }

    try {
      appendAuditRecord({
        store,
        env,
        record: buildAuditRecord({
          ...base,
          phase: "result",
          target: prepared.target ?? null,
          args: prepared.auditArgs ?? body ?? null,
          status: 200,
          code: "ok",
          durationMs: Date.now() - startedAt,
          summary: summarize(action, result),
        }),
      });
    } catch (err) {
      logger?.error?.(`winch: operator audit result write failed: ${err?.message ?? err}`);
      const wrapped = operatorError(500, "internal_error", "operator audit result could not be written", {
        outcome: result,
      });
      wrapped.audited = true;
      throw wrapped;
    }
    return result;
  }

  return {
    actions: ACTION_NAMES,
    run,
    repoLocks,
  };
}
