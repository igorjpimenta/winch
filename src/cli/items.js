import { parseArgs } from "node:util";
import { readyTasks } from "../readiness.js";
import { tick } from "../watcher.js";
import { closeHitlAndFreeParents, isHitlChild } from "../hitl.js";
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

function hitlRow(r) {
  let input = null;
  try { input = JSON.parse(r.tool_input_json); } catch { input = null; }
  let response = null;
  if (r.response_json) {
    try { response = JSON.parse(r.response_json); } catch { response = null; }
  }
  return {
    id: r.id,
    kind: r.kind,
    status: r.status,
    harness: r.harness,
    agentId: r.agent_id,
    externalSessionId: r.external_session_id,
    sessionId: r.session_id,
    itemId: r.item_id,
    attemptId: r.attempt_id,
    admissionId: r.admission_id,
    consumerId: r.consumer_id,
    toolUseId: r.tool_use_id,
    toolName: r.tool_name,
    input,
    note: r.decision_note,
    decidedBy: r.decided_by,
    interrupt: Boolean(r.interrupt),
    answers: response?.answers ?? null,
    response: response?.response ?? null,
    waiterLostAt: r.waiter_lost_at,
    decidedAt: r.decided_at,
    consumedAt: r.consumed_at,
    reusedFrom: r.reused_from,
    createdAt: r.created_at,
    heartbeatAt: r.heartbeat_at,
  };
}

export function runHitl({ rest, openStore }) {
  const [sub, ...subRest] = rest ?? [];
  if (sub === "sweep") {
    const { values } = parseArgs({
      args: subRest,
      options: { config: { type: "string" } },
      allowPositionals: true,
    });
    const store = openStore(loadConfig(values));
    try {
      const marked = store.hitl.sweepWaiters();
      console.log(JSON.stringify({ ok: true, marked }, null, 2));
    } finally {
      store.close();
    }
    return;
  }
  if (sub === "answer") {
    const { values, positionals } = parseArgs({
      args: subRest,
      options: {
        "answers-json": { type: "string" },
        response: { type: "string" },
        config: { type: "string" },
      },
      allowPositionals: true,
    });
    const id = positionals[0];
    if (!id) fail("usage: winch hitl answer <id> --answers-json JSON [--response TEXT]");
    if (!values["answers-json"]) fail("usage: winch hitl answer <id> --answers-json JSON [--response TEXT]");
    let answers;
    try { answers = JSON.parse(String(values["answers-json"])); } catch (err) {
      fail(`winch hitl answer: --answers-json is not valid JSON: ${err?.message ?? err}`, 1);
    }
    const store = openStore(loadConfig(values));
    try {
      const row = store.hitl.get(id);
      if (!row) fail(`winch hitl answer: not found: ${id}`, 1);
      if (row.kind !== "poll") fail(`winch hitl answer: ${id} is not a poll request (kind ${row.kind}) — use winch permission allow|deny`, 1);
      let result;
      try {
        result = store.hitl.answerPoll({
          id,
          answers,
          response: values.response !== undefined ? values.response : null,
          decidedBy: "operator",
        });
      } catch (err) {
        fail(`winch hitl answer: ${err?.message ?? err}`, 1);
      }
      if (!result?.ok) {
        if (result?.error === "not_found") fail(`winch hitl answer: not found: ${id}`, 1);
        if (result?.error === "wrong_kind") fail(`winch hitl answer: ${id} is not a poll request`, 1);
        fail(`winch hitl answer: ${id} is ${result?.request?.status ?? result?.error ?? "not pending"}`, 1);
      }
      console.log(JSON.stringify({ ok: true, request: hitlRow(result.request) }, null, 2));
    } finally {
      store.close();
    }
    return;
  }
  const { values } = parseArgs({
    args: rest ?? [],
    options: { status: { type: "string" }, config: { type: "string" } },
    allowPositionals: true,
  });
  const store = openStore(loadConfig(values));
  try {
    const want = values.status ?? null;
    const rows = store.item.list({ kind: "task" })
      .filter((t) => isHitlChild(t))
      .filter((t) => (want ? t.status === want : t.status !== "done" && t.status !== "cancelled"))
      .map((t) => {
        const artifacts = store.artifact.listFor(t.id);
        const parents = store.dep.listIncoming(t.id)
          .map((e) => store.task.get(e.from_id))
          .filter(Boolean)
          .map((p) => ({ id: p.id, title: p.title, status: p.status }));
        const parentUris = new Set(artifacts.map((a) => a.uri));
        for (const p of store.dep.listIncoming(t.id)) {
          for (const a of store.artifact.listFor(p.from_id)) {
            if (!parentUris.has(a.uri)) {
              artifacts.push({ ...a, via: p.from_id });
              parentUris.add(a.uri);
            }
          }
        }
        return {
          taskId: t.id,
          title: t.title,
          status: t.status,
          acceptance: t.acceptance,
          artifacts: artifacts.map((a) => ({ kind: a.kind, uri: a.uri, label: a.label, via: a.via })),
          parents,
        };
      });
    const requestStatus = want ?? "pending";
    console.log(JSON.stringify({
      hitl: rows,
      permissions: store.hitl.list({ kind: "permission", status: requestStatus }).map(hitlRow),
      polls: store.hitl.list({ kind: "poll", status: requestStatus }).map(hitlRow),
    }, null, 2));
  } finally {
    store.close();
  }
}

export function runPermission({ rest, openStore }) {
  const [sub, ...subRest] = rest ?? [];
  if (!["list", "allow", "deny"].includes(sub)) {
    fail("usage: winch permission (list|allow|deny) …");
  }
  const { values, positionals } = parseArgs({
    args: subRest,
    options: {
      status: { type: "string" },
      item: { type: "string" },
      agent: { type: "string" },
      note: { type: "string" },
      interrupt: { type: "boolean" },
      limit: { type: "string" },
      config: { type: "string" },
    },
    allowPositionals: true,
  });
  const store = openStore(loadConfig(values));
  try {
    if (sub === "list") {
      const limit = values.limit !== undefined ? Number(values.limit) : null;
      if (limit !== null && (!Number.isInteger(limit) || limit <= 0)) {
        fail(`winch: --limit must be a positive integer, got ${JSON.stringify(values.limit)}`);
      }
      const rows = store.hitl.list({
        kind: "permission",
        status: values.status ?? null,
        itemId: values.item ?? null,
        agentId: values.agent ?? null,
        limit,
      });
      console.log(JSON.stringify(rows.map(hitlRow), null, 2));
      return;
    }
    const id = positionals[0];
    if (!id) fail(`usage: winch permission ${sub} <id>${sub === "deny" ? " [--note TEXT] [--interrupt]" : " [--note TEXT]"}`);
    const row = store.hitl.get(id);
    if (!row) fail(`winch permission ${sub}: not found: ${id}`, 1);
    if (row.kind !== "permission") {
      fail(`winch permission ${sub}: ${id} is not a permission request (kind ${row.kind}) — use winch hitl answer`, 1);
    }
    const result = store.hitl.decidePermission({
      id,
      decision: sub,
      note: values.note ?? null,
      decidedBy: "operator",
      interrupt: sub === "deny" && Boolean(values.interrupt),
    });
    if (!result?.ok) {
      if (result?.error === "not_pending") fail(`winch permission ${sub}: ${id} is already ${result.request?.status ?? "decided"}`, 1);
      fail(`winch permission ${sub}: ${result?.error === "wrong_kind" ? "not a permission request" : result?.error ?? "failed"}: ${id}`, 1);
    }
    console.log(JSON.stringify({ ok: true, request: hitlRow(result.request) }, null, 2));
  } finally {
    store.close();
  }
}

export function runResolve({ rest, openStore }) {
  const { values, positionals } = parseArgs({
    args: rest,
    options: { note: { type: "string" }, config: { type: "string" } },
    allowPositionals: true,
  });
  const taskId = positionals[0];
  if (!taskId) fail("usage: winch resolve <taskId> [--note <text>]");
  const store = openStore(loadConfig(values));
  try {
    const task = store.task.get(taskId);
    if (!task) fail(`winch resolve: not found: ${taskId}`);
    if (!isHitlChild(task)) {
      fail(`winch resolve: ${taskId} is not a HITL child (assignee ${task.assignee_agent ?? "none"}) — only human-assigned review children resolve here`);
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
