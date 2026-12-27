// assign.js — route an item to an agent; the row is the wake.
//
// The tool still takes only `agent`. The harness is not a parameter: it is
// stamped from the caller's declared transport identity, so an assignment can
// never name an agent without saying which harness it belongs to. The reserved
// agent `human` gets the reserved harness `human_in_the_loop` instead.
import { ok, err, noRouteWarning } from "./shared.js";

async function assignStory(store, logger, { args, identity, qualified, target }) {
  const story = store.story.get(target);
  if (story.status === "done" || story.status === "cancelled") {
    return err(`${story.id} is ${story.status}; only live stories can be assigned.`, "rejected", { id: story.id });
  }
  if (args?.agent === null || args?.agent === "") {
    return err(`${story.id}: agent is required; null/unassigned is not allowed.`, "rejected", { id: story.id });
  }
  try {
    const assigned = args?.agent === undefined ? story.assignee_agent ?? null : (args.agent || null);
    const updated = store.story.update(story.id, {
      assigned,
      assigneeHarness: assigned ? identity.harness : null,
      tags: args?.tags !== undefined ? args.tags : story.tags ?? undefined,
    });
    return announceStory(store, logger, { story, updated, assigned, qualified, identity });
  } catch (e) {
    return err(`backlog_assign failed: ${e?.message}`, "rejected", { id: story.id });
  }
}

function announceStory(store, logger, { story, updated, assigned, qualified, identity }) {
  store.event.append({
    itemId: story.id,
    fromStatus: story.status,
    toStatus: updated.status,
    kind: "story.assigned",
    actor: qualified,
    note: `assign ${assigned ?? "nobody"}`,
  });
  logger?.info?.(`backlog: ${qualified} assigned ${story.id} -> ${assigned ?? "nobody"}`);
  // Wake signal only when the write actually enqueued: routesForEvent
  // admits story.assigned solely from ready.
  const warning = updated.status === "ready" ? noRouteWarning(store, updated.assignee_harness) : null;
  if (warning) logger?.warn?.(`backlog: ${warning.message}`);
  return ok(
    JSON.stringify({ ok: true, story: { id: updated.id, status: updated.status, assigned: updated.assignee_agent, tags: updated.tags }, ...(warning ? { warning } : {}) }),
    { status: "ok", level: "story", id: updated.id, assigned: updated.assignee_agent, agent: identity.agent, ...(warning ? { warning } : {}) }
  );
}

async function assignTask(store, logger, { args, identity, qualified, target }) {
  const task = store.task.get(target);
  if (args?.agent === null || args?.agent === "" || args?.agent === undefined) {
    return err(`${task.id}: agent is required; null/unassigned is not allowed.`, "rejected", { taskId: task.id });
  }
  try {
    const updated = store.task.assign({
      id: task.id,
      agentId: args?.agent ?? null,
      harness: identity.harness,
      actor: qualified,
      tags: args?.tags,
    });
    logger?.info?.(`backlog: ${qualified} assigned ${task.id} -> ${updated.assignee_agent ?? "nobody"}`);
    // Wake signal only when the write actually enqueued: routesForEvent
    // admits task.assigned solely from ready.
    const warning = updated.status === "ready" ? noRouteWarning(store, updated.assignee_harness) : null;
    if (warning) logger?.warn?.(`backlog: ${warning.message}`);
    return ok(
      JSON.stringify({ ok: true, task: { id: updated.id, status: updated.status, assigned: updated.assignee_agent, tags: updated.tags }, ...(warning ? { warning } : {}) }),
      { status: "ok", taskId: updated.id, assigned: updated.assignee_agent, agent: identity.agent, ...(warning ? { warning } : {}) }
    );
  } catch (e) {
    return err(`backlog_assign failed: ${e?.message}`, "rejected", { taskId: task.id });
  }
}

async function backlogAssign(store, logger, { args, identity }) {
  const qualified = `${identity.harness}:${identity.agent}`;
  const target = args?.id;
  const kind = target ? store.itemKindOf(target) : null;
  if (!kind) return err(`backlog_assign: not found: ${target}`, "not_found", { id: target ?? null });

  if (kind === "story") return assignStory(store, logger, { args, identity, qualified, target });
  if (kind !== "task") {
    return err(`backlog_assign: ${target} is an ${kind}; assign a task or a story.`, "rejected", { id: target });
  }
  return assignTask(store, logger, { args, identity, qualified, target });
}

export function createAssignTools({ store, logger }) {
  return {
    backlog_assign: (args, identity, cfg) => backlogAssign(store, logger, { args, identity, cfg }),
  };
}
