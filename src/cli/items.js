import { parseArgs } from "node:util";
import { readyTasks } from "../readiness.js";
import { tick } from "../watcher.js";
import { HUMAN_AGENT } from "../identity/reserved.js";
import { listHitl } from "../operator/views.js";
import { resolveHitl } from "../operator/actions.js";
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

export function runHitl({ rest, openStore }) {
  const { values } = parseArgs({
    args: rest,
    options: { status: { type: "string" }, config: { type: "string" } },
    allowPositionals: true,
  });
  const store = openStore(loadConfig(values));
  try {
    console.log(JSON.stringify(listHitl(store, { status: values.status ?? null }), null, 2));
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
    let out;
    try {
      out = resolveHitl(store, {
        taskId,
        note: values.note ?? null,
        actor: "operator",
        allowTerminal: true,
      });
    } catch (err) {
      if (err.code === "not_found") fail(`winch resolve: not found: ${taskId}`, 2);
      if (/is not a HITL child/.test(err.message)) {
        const task = store.task.get(taskId);
        fail(`winch resolve: ${taskId} is not a HITL child (assignee ${task?.assignee_agent ?? "none"}) — only human-assigned review children resolve here`, 2);
      }
      fail(`winch resolve: ${err.message}`, 2);
    }
    const payload = out.alreadyResolved
      ? { ok: true, task: out.task, doneTasks: out.doneTasks, alreadyResolved: true }
      : { ok: true, task: out.task, doneTasks: out.doneTasks, freedParents: out.freedParents };
    console.log(JSON.stringify(payload, null, 2));
  } finally {
    store.close();
  }
}
