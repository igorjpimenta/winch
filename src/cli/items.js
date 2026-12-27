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

// One HITL review row: the child's artifacts plus anything attached to its
// parents, and the parents themselves.
function hitlRow(store, t) {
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
  return {
    taskId: t.id,
    title: t.title,
    status: t.status,
    acceptance: t.acceptance,
    artifacts: artifacts.map((a) => ({ kind: a.kind, uri: a.uri, label: a.label, via: a.via })),
    parents,
  };
}

export function runHitl({ rest, openStore }) {
  const { values } = parseArgs({
    args: rest,
    options: { status: { type: "string" }, config: { type: "string" } },
    allowPositionals: true,
  });
  const store = openStore(loadConfig(values));
  try {
    const want = values.status ?? null;
    const rows = store.item.list({ kind: "task" })
      .filter((t) => isHitlChild(t))
      .filter((t) => (want ? t.status === want : t.status !== "done" && t.status !== "cancelled"))
      .map((t) => hitlRow(store, t));
    console.log(JSON.stringify(rows, null, 2));
  } finally {
    store.close();
  }
}

// Close the HITL child and shape the operator's response object.
function resolveHitlTask(store, task, values) {
  if (task.status === "done" || task.status === "cancelled") {
    return { ok: true, task: { id: task.id, status: task.status }, doneTasks: [], alreadyResolved: true };
  }
  const note = values.note ?? "resolved by operator";
  const out = closeHitlAndFreeParents(store, task.id, {
    actor: "operator",
    resultSummary: note,
    note: `hitl resolved: ${note}`,
  });
  return {
    ok: true,
    task: { id: task.id, status: store.task.get(task.id)?.status },
    doneTasks: out.doneTasks,
    freedParents: out.resumed,
  };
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
    console.log(JSON.stringify(resolveHitlTask(store, task, values), null, 2));
  } finally {
    store.close();
  }
}
