// hitl.js — provider-neutral human-in-the-loop helpers over the store API.
// A HITL child is a task assigned to the reserved human pair; closing it
// frees parents parked on its dependency edge.

import { depsResolved } from "./store/deps/policy.js";

export function isApprovalTask(task) {
  return !!task && task.execution_kind === "approval";
}

export function isHitlChild(task) {
  return !!task && task.assignee_agent === "human" && task.assignee_harness === "human_in_the_loop"
    && !isApprovalTask(task);
}

export function openHitlChildren(store, parentId) {
  return store.dep.listOutgoing(parentId)
    .map((e) => store.task.get(e.to_id))
    .filter((c) => isHitlChild(c) && c.status !== "done" && c.status !== "cancelled");
}

export function hitlParents(store, childId) {
  return store.dep.listIncoming(childId)
    .map((e) => store.task.get(e.from_id))
    .filter(Boolean);
}

/**
 * Close a HITL child (or any task) and cascade parents parked on it: resume
 * dependency waits, then done any parent whose deps are now resolved and
 * that is not mid-claim. Used by `winch hitl resolve` and plugin outcomes.
 */
export function closeHitlAndFreeParents(store, taskId, { actor = "system", resultSummary, note } = {}) {
  const out = { doneTasks: [], resumed: [] };
  const task = store.task.get(taskId);
  if (!task || isApprovalTask(task)) return out;
  const children = openHitlChildren(store, task.id);
  const parents = isHitlChild(task) ? hitlParents(store, task.id) : [];

  for (const c of children) {
    if (c.status !== "done" && c.status !== "cancelled") {
      store.task.update(c.id, {
        status: "done",
        result_summary: resultSummary ?? `resolved by ${actor}`,
        actor,
        note: note ?? `hitl resolved: ${actor}`,
      });
      out.doneTasks.push(c.id);
    }
  }
  if (task.status !== "done" && task.status !== "cancelled") {
    store.task.update(task.id, {
      status: "done",
      result_summary: resultSummary ?? `resolved by ${actor}`,
      actor,
      note: note ?? `hitl resolved: ${actor}`,
    });
    out.doneTasks.push(task.id);
  }
  store.task.resumeDependencyWaits();

  const waiting = new Map();
  for (const p of parents) waiting.set(p.id, p);
  for (const c of children) {
    for (const p of hitlParents(store, c.id)) waiting.set(p.id, p);
  }
  for (const p of waiting.values()) {
    const cur = store.task.get(p.id);
    if (!cur || cur.status === "done" || cur.status === "cancelled" || cur.status === "in_progress") continue;
    if (!depsResolved(store, cur.id)) continue;
    store.task.update(cur.id, {
      status: "done",
      result_summary: resultSummary ?? `closed via HITL child ${task.id} (${actor})`,
      actor,
      note: note ?? `closed via HITL child: ${task.id}`,
    });
    out.doneTasks.push(cur.id);
    store.task.resumeDependencyWaits();
    out.resumed.push(cur.id);
  }
  return out;
}
