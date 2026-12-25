import { parseArgs } from "node:util";
import { readyTasks } from "../readiness.js";
import { tick } from "../watcher.js";
import { closeHitlAndFreeParents, isApprovalTask, isHitlChild } from "../hitl.js";
import { notifyApprovalDecision } from "../approvals/runtime.js";
import { HUMAN_AGENT } from "../identity/reserved.js";
import { fail, loadConfig } from "./runtime.js";

export function runWatch({ rest, openStore }) {
  const { values } = parseArgs({
    args: rest,
    options: { config: { type: "string" } },
    allowPositionals: true,
  });
  const store = openStore(loadConfig(values));
  try {
    console.log(JSON.stringify(tick(store)));
  } finally {
    store.close();
  }
}

export function runResume({ rest, openStore }) {
  const { values, positionals } = parseArgs({
    args: rest,
    options: { actor: { type: "string" } },
    allowPositionals: true,
  });
  const taskId = positionals[0];
  if (!taskId) fail("usage: winch resume <taskId> [--actor <name>]");
  const store = openStore();
  try {
    const r = store.task.resumeGate({ id: taskId, actor: values.actor ?? "operator" });
    if (!r) fail(`not resumable: ${taskId}`, 1);
    console.log(JSON.stringify(r, null, 2));
  } finally {
    store.close();
  }
}

export function runNext({ openStore }) {
  const store = openStore();
  try {
    // Human work lives in `winch hitl` — keep it out of the agent queue.
    const rows = readyTasks(store, { limit: 20 })
      .filter((r) => r.task.assignee_agent !== HUMAN_AGENT);
    console.log(JSON.stringify(
      rows.map((r) => ({ taskId: r.task.id, title: r.task.title, assigned: r.task.assignee_agent, story: r.story.id, epic: r.epic.id })),
      null, 2
    ));
  } finally {
    store.close();
  }
}

function failJson(message, extra = {}, code = 2) {
  console.error(JSON.stringify({ ok: false, error: message, ...extra }));
  process.exit(code);
}

export function runHitl({ rest, openStore }) {
  if (rest?.[0] === "resolve") {
    return runHitlResolve({ rest: rest.slice(1), openStore });
  }
  if (rest?.[0] === "stats") {
    return runHitlStats({ rest: rest.slice(1), openStore });
  }
  let parsed;
  try {
    parsed = parseArgs({
      args: rest ?? [],
      options: { status: { type: "string" }, config: { type: "string" } },
      allowPositionals: true,
    });
  } catch (err) {
    fail(`winch hitl: ${err?.message ?? err}`, 2);
  }
  const { values } = parsed;
  const store = openStore(loadConfig(values));
  try {
    try { store.approval?.expireStale?.({ at: Date.now() }); } catch {}
    const want = values.status ?? null;
    const rows = store.item.list({ kind: "task" })
      .map((t) => {
        const approval = store.approval?.getByHitlItemId?.(t.id) ?? null;
        return { t, approval };
      })
      .filter(({ t, approval }) => isHitlChild(t) || isApprovalTask(t) || Boolean(approval))
      .filter(({ t, approval }) => {
        if (approval) {
          return want
            ? t.status === want || approval.status === want || approval.stage === want
            : approval.stage === "human" && approval.status === "pending";
        }
        return want ? t.status === want : t.status !== "done" && t.status !== "cancelled";
      })
      .map(({ t, approval }) => {
        const artifacts = store.artifact.listFor(t.id);
        const parents = store.dep.listIncoming(t.id)
          .map((e) => store.task.get(e.from_id))
          .filter(Boolean)
          .map((p) => ({ id: p.id, title: p.title, status: p.status }));
        // artifacts.uri is globally unique — a PR attached before spawn
        // sits on the parent; surface both so the reviewer finds the link.
        const parentUris = new Set(artifacts.map((a) => a.uri));
        for (const p of store.dep.listIncoming(t.id)) {
          for (const a of store.artifact.listFor(p.from_id)) {
            if (!parentUris.has(a.uri)) {
              artifacts.push({ ...a, via: p.from_id });
              parentUris.add(a.uri);
            }
          }
        }
        const base = {
          taskId: t.id,
          title: t.title,
          status: t.status,
          acceptance: t.acceptance,
          executionKind: t.execution_kind ?? null,
          artifacts: artifacts.map((a) => ({ kind: a.kind, uri: a.uri, label: a.label, via: a.via })),
          parents,
        };
        if (!approval) return base;
        const details = {
          id: approval.id,
          tool: approval.toolName,
          toolName: approval.toolName,
          args: approval.args,
          origin: approval.origin,
          target: approval.targetItemId,
          targetItemId: approval.targetItemId,
          status: approval.status,
          decision: approval.status,
          stage: approval.stage,
          ownerAgent: approval.ownerAgent,
          ownerHarness: approval.ownerHarness,
          ownerDecision: approval.ownerDecision,
          ownerConfidence: approval.ownerConfidence,
          ownerNote: approval.ownerNote,
          ownerAnsweredAt: approval.ownerAnsweredAt,
          confidenceThreshold: approval.confidenceThreshold,
          humanDecision: approval.humanDecision,
          humanDecider: approval.humanDecider,
          humanNote: approval.humanNote,
          humanDecidedAt: approval.humanDecidedAt,
          escalationReason: approval.escalationReason,
          escalatedAt: approval.escalatedAt,
          expiresAt: approval.expiresAt,
          decider: approval.decider,
          note: approval.decisionNote,
          requestedAt: approval.requestedAt,
          decidedAt: approval.decidedAt,
          consumedAt: approval.consumedAt,
          serverId: approval.serverId,
        };
        return {
          ...base,
          approvalId: approval.id,
          approval: details,
          tool: details.tool,
          args: details.args,
          origin: details.origin,
          target: details.target,
          decision: details.decision,
          stage: details.stage,
          ownerAgent: details.ownerAgent,
          decider: details.decider,
          note: details.note,
          requestedAt: details.requestedAt,
          decidedAt: details.decidedAt,
          consumedAt: details.consumedAt,
        };
      });
    console.log(JSON.stringify(rows, null, 2));
  } finally {
    store.close();
  }
}

const HITL_RESOLVE_USAGE = "usage: winch hitl resolve <itemId> [--approve|--deny] [--note <text>]";
const HITL_STATS_USAGE = "usage: winch hitl stats [--since-ms N] [--config JSON|PATH]";

export function runHitlStats({ rest, openStore }) {
  let values;
  try {
    ({ values } = parseArgs({
      args: rest ?? [],
      options: { "since-ms": { type: "string" }, config: { type: "string" } },
      allowPositionals: false,
      strict: true,
    }));
  } catch (err) {
    fail(HITL_STATS_USAGE, 2);
  }
  let since = null;
  if (values["since-ms"] !== undefined) {
    since = Number(values["since-ms"]);
    if (!Number.isInteger(since) || since < 0) fail(`${HITL_STATS_USAGE}: --since-ms must be a non-negative integer`, 2);
  }
  const store = openStore(loadConfig(values));
  try {
    console.log(JSON.stringify(store.approval.stats({ since }), null, 2));
  } finally {
    store.close();
  }
}

export async function runHitlResolve({ rest, openStore }) {
  let values, positionals;
  try {
    ({ values, positionals } = parseArgs({
      args: rest ?? [],
      options: {
        approve: { type: "boolean" },
        deny: { type: "boolean" },
        note: { type: "string" },
        config: { type: "string" },
      },
      allowPositionals: true,
      strict: true,
    }));
  } catch (err) {
    fail(HITL_RESOLVE_USAGE, 2);
  }
  if (positionals.length !== 1 || !positionals[0]) {
    fail(HITL_RESOLVE_USAGE, 2);
  }
  const taskId = positionals[0];
  const store = openStore(loadConfig(values));
  try {
    const task = store.task.get(taskId);
    if (!task) failJson(`winch hitl resolve: not found: ${taskId}`, { reason: "not_found", taskId });
    const approval = store.approval?.getByHitlItemId?.(task.id) ?? null;
    if (isApprovalTask(task) || approval) {
      if (!approval) {
        failJson(`winch hitl resolve: approval record not found for ${taskId}`, { reason: "not_found", taskId });
      }
      if (values.approve && values.deny) {
        failJson(HITL_RESOLVE_USAGE, { reason: "flag_conflict", taskId }, 2);
      }
      if (!values.approve && !values.deny) {
        failJson(HITL_RESOLVE_USAGE, { reason: "decision_required", taskId }, 2);
      }
      if (approval.status !== "pending") {
        failJson(
          `winch hitl resolve: approval ${approval.id} is already ${approval.status}`,
          { reason: "already_decided", taskId, approvalId: approval.id, status: approval.status },
          1,
        );
      }
      if (approval.stage !== "human") {
        failJson(
          `winch hitl resolve: approval ${approval.id} is in stage ${approval.stage}; only escalated human polls resolve here`,
          { reason: "not_human_stage", taskId, approvalId: approval.id, stage: approval.stage },
          1,
        );
      }
      let decided;
      try {
        decided = store.approval.decide({
          approvalId: approval.id,
          decision: values.approve ? "approved" : "denied",
          decider: "operator",
          note: values.note ?? null,
        });
      } catch (err) {
        failJson(
          `winch hitl resolve: ${err?.message ?? err}`,
          { reason: err?.code ?? "decide_failed", taskId, approvalId: approval.id },
          1,
        );
      }
      if (decided.mirrorRequired) {
        console.log(JSON.stringify({
          ok: true,
          approvalId: approval.id,
          taskId: task.id,
          decision: decided.approval?.humanDecision ?? decided.approval?.status,
          status: decided.approval?.status ?? null,
          stage: decided.approval?.stage ?? null,
          decider: decided.approval?.humanDecider ?? "operator",
          note: decided.approval?.humanNote ?? null,
          task: { id: task.id, status: decided.task?.status ?? null },
          targetRestored: false,
          mirrorRequired: true,
          rewoken: decided.reWoken ?? null,
          notified: false,
          notify: null,
        }, null, 2));
        return;
      }
      const notify = await notifyApprovalDecision({
        store,
        approvalId: approval.id,
        serverId: approval.serverId,
      });
      console.log(JSON.stringify({
        ok: true,
        approvalId: approval.id,
        taskId: task.id,
        decision: decided.approval?.status ?? decided.approval?.decision,
        status: decided.approval?.status ?? null,
        stage: decided.approval?.stage ?? null,
        decider: decided.approval?.decider ?? "operator",
        note: decided.approval?.decisionNote ?? null,
        task: { id: task.id, status: decided.task?.status ?? null },
        targetRestored: Boolean(decided.targetRestored),
        mirrorRequired: false,
        rewoken: null,
        notified: notify.ok ? Boolean(notify.notified) : false,
        notify,
      }, null, 2));
      if (!notify.ok) {
        console.error(`winch hitl resolve: approval notify failed after commit: ${notify.message ?? notify.reason}`);
        process.exitCode = 1;
      }
      return;
    }

    if (values.approve || values.deny) {
      failJson(
        `winch hitl resolve: ${taskId} is an artifact HITL child; --approve/--deny apply to approval tasks only`,
        { reason: "flags_not_allowed", taskId },
        2,
      );
    }
    if (!isHitlChild(task)) {
      failJson(
        `winch hitl resolve: ${taskId} is not a HITL child (assignee ${task.assignee_agent ?? "none"}) — only human-assigned review children resolve here`,
        { reason: "not_hitl", taskId },
        2,
      );
    }
    if (task.status === "done" || task.status === "cancelled") {
      console.log(JSON.stringify({ ok: true, task: { id: task.id, status: task.status }, doneTasks: [], alreadyResolved: true }, null, 2));
      return;
    }
    const note = values.note ?? "resolved by operator";
    const out = closeHitlAndFreeParents(store, task.id, {
      actor: "operator",
      resultSummary: note,
      note: `hitl resolved: ${note}`,
    });
    console.log(JSON.stringify({
      ok: true,
      task: { id: task.id, status: store.task.get(task.id)?.status },
      doneTasks: out.doneTasks,
      freedParents: out.resumed,
    }, null, 2));
  } finally {
    store.close();
  }
}
