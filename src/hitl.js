// hitl.js — provider-neutral human-in-the-loop helpers over the store API.
// A HITL child is a task assigned to the reserved human pair; closing it
// frees parents parked on its dependency edge.

import { depsResolved } from "./store/deps/policy.js";

export function isHitlChild(task) {
  return !!task && task.assignee_agent === "human" && task.assignee_harness === "human_in_the_loop";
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
 * that is not mid-claim. Used by `winch resolve` and plugin outcomes.
 */
// Close the child task and every open HITL sibling, then resume the waits.
function closeHitlTasks(store, { task, children, actor, resultSummary, note, out }) {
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
}

// Parents parked on the closed edge are done only when their own deps are
// resolved and they are not mid-claim; each completion resumes waits again.
function freeWaitingParents(store, { task, children, parents, actor, resultSummary, note, out }) {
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
}

export function closeHitlAndFreeParents(store, taskId, { actor = "system", resultSummary, note } = {}) {
  const out = { doneTasks: [], resumed: [] };
  const task = store.task.get(taskId);
  if (!task) return out;
  const children = openHitlChildren(store, task.id);
  const parents = isHitlChild(task) ? hitlParents(store, task.id) : [];
  closeHitlTasks(store, { task, children, actor, resultSummary, note, out });
  freeWaitingParents(store, { task, children, parents, actor, resultSummary, note, out });
  return out;
}
