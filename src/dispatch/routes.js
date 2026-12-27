// routes.js — route a lifecycle event to wake admissions: which agent and
// harness should be offered work because of this transition.

import { HUMAN_AGENT, HUMAN_HARNESS } from "../identity/reserved.js";

export function isHuman(agent, harness) {
  return agent === HUMAN_AGENT || harness === HUMAN_HARNESS;
}

export function add(out, { itemId, kind, agent, harness, reason }) {
  if (!itemId || !agent || isHuman(agent, harness)) return;
  out.push({ itemId, kind, agentId: agent, harness: harness || "*", reason });
}

// A start row wakes a consumer to work an item, so the admission's harness
// must still be the item's assignee harness (reassignment leaves stale rows)
// and the item must not be parked on a gate — otherwise a consumer keeps
// waking for work its harness can never claim, or work a human now owns.
export function startEligible(store, itemId, harness) {
  const item = store.task.get(itemId);
  return Boolean(item) && item.assignee_harness === harness && item.status !== "blocked";
}

function routeAppend(out, ev, item) {
  if (item.status !== "ready") return;
  add(out, {
    itemId: ev.epicId ?? item.id,
    kind: "append",
    agent: ev.epicCreatedBy ?? item.createdBy,
    harness: ev.epicAssigneeHarness ?? "*",
    reason: ev.kind,
  });
}

function routeReview(out, ev, item) {
  if (item.kind !== "epic") return;
  add(out, {
    itemId: item.id,
    kind: "review",
    agent: ev.epicCreatedBy ?? item.createdBy,
    harness: ev.epicAssigneeHarness ?? "*",
    reason: ev.kind,
  });
}

const READY_ROUTE_KINDS = {
  "task.created": "task",
  "task.assigned": "task",
  "task.released": "task",
  "task.restored": "task",
  "gate.resolved": "task",
  "story.created": "story",
  "story.assigned": "story",
};

function routeReady(out, ev, item) {
  const kind = READY_ROUTE_KINDS[ev.kind];
  if (kind && item.status === "ready") {
    add(out, { itemId: item.id, kind, agent: item.assigned, harness: item.assigneeHarness, reason: ev.kind });
  }
}

export function collectRoutes(out, ev, item) {
  switch (ev.kind) {
    case "task.appended":
      return routeAppend(out, ev, item);
    case "epic.completed":
      return routeReview(out, ev, item);
    default:
      return routeReady(out, ev, item);
  }
}
