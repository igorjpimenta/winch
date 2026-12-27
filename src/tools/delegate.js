// delegate.js — hand work to another worker without changing the parent's
// accountable assignee. The child is the worker's item; the parent stays with
// the accountable and waits on the child.
import { addDep } from "../store/deps/policy.js";
import { HUMAN_AGENT, HUMAN_HARNESS } from "../identity/reserved.js";
import { clampNote, err, ok } from "./shared.js";

function delegateInput(store, args, identity) {
  const parentId = args?.taskId;
  if (!parentId) return { error: err("backlog_delegate: taskId is required", "rejected") };
  const parent = store.task.get(parentId);
  if (!parent) return { error: err(`backlog_delegate: task not found: ${parentId}`, "not_found") };

  const worker = args?.agent;
  if (worker === null || worker === "" || worker === undefined) {
    return { error: err("backlog_delegate: agent is required", "rejected", { taskId: parent.id }) };
  }
  const childKey = (args?.childKey === null || args?.childKey === undefined) || args.childKey === "" ? null : String(args.childKey);
  const visitSeq = (args?.visitSeq === null || args?.visitSeq === undefined) ? 0 : Number(args.visitSeq);
  if (!Number.isInteger(visitSeq) || visitSeq < 0) {
    return { error: err("backlog_delegate: visitSeq must be a non-negative integer", "rejected", { taskId: parent.id }) };
  }
  if (parent.assignee_agent && parent.assignee_agent !== identity.agent) {
    return {
      error: err(
        `${parent.id} is assigned to ${parent.assignee_agent}, not ${identity.agent}; only the accountable can delegate it.`,
        "not_assignee",
        { taskId: parent.id, assigned: parent.assignee_agent }
      ),
    };
  }
  const depWait = parent.status === "blocked" && parent.state_json?.wait?.kind === "deps";
  return { parent, worker, childKey, visitSeq, depWait };
}

// A retry of the same (parent, childKey, visitSeq) is a lookup, not a
// second delegation. Do it before the blocked check: the first attempt
// parked the parent.
function delegateReuse(store, { parent, worker, childKey, visitSeq, identity }) {
  const existing = store.item.byChild(parent.id, childKey, visitSeq);
  if (!existing) return null;
  addDep(store, parent.id, existing.id);
  if (!["blocked", "done", "cancelled", "review"].includes(parent.status) &&
      existing.status !== "done" && existing.status !== "cancelled") {
    store.task.blockOnDeps({
      id: parent.id,
      note: `delegated ${existing.id} to ${existing.assignee_agent ?? worker}`,
      childId: existing.id,
      actor: `${identity.harness}:${identity.agent}`,
    });
  }
  const freshParent = store.task.get(parent.id);
  return ok(
    JSON.stringify({
      ok: true,
      reused: true,
      parent: { id: freshParent.id, status: freshParent.status, assigned: freshParent.assignee_agent },
      child: { id: existing.id, status: existing.status, assigned: existing.assignee_agent, childKey, visitSeq },
    }),
    { status: "ok", taskId: parent.id, childId: existing.id, agent: identity.agent, reused: true }
  );
}

function delegateGate(store, { parent, args, depWait }) {
  if (parent.status === "done" || parent.status === "cancelled") {
    return err(`${parent.id} is ${parent.status}; only live tasks can delegate.`, "rejected", { taskId: parent.id });
  }
  if (parent.status === "blocked" && !depWait) {
    return err(`${parent.id} is already blocked; resolve or close its current wait before delegating again.`, "rejected", { taskId: parent.id });
  }
  if (parent.status === "review") {
    return err(`${parent.id} is in review; accept or return it before delegating.`, "rejected", { taskId: parent.id });
  }
  if (!args?.title) return err("backlog_delegate: title is required", "rejected", { taskId: parent.id });
  return null;
}

function prepareDelegation(store, { parent, identity }) {
  if (!parent.assignee_agent) {
    store.task.assign({ id: parent.id, agentId: identity.agent, harness: identity.harness, actor: `${identity.harness}:${identity.agent}` });
  }

  if (identity.session) {
    return store.session.ensure({
      harness: identity.harness,
      agentId: identity.agent,
      externalSessionId: identity.session,
      itemId: parent.id,
      kind: "claim",
    });
  }
  return null;
}

function delegateChild(store, { parent, identity, worker, childKey, visitSeq, parentSession, args }) {
  return store.task.create({
    storyId: parent.id,
    title: args.title,
    description: args.description ?? null,
    acceptance: args.acceptance ?? parent.acceptance ?? null,
    status: "backlog",
    executionKind: args.executionKind ?? "manual",
    executionArgs: args.executionArgs,
    tags: args.tags ?? parent.tags,
    assigned: worker,
    assigneeHarness: worker === HUMAN_AGENT ? HUMAN_HARNESS : identity.harness,
    childKey,
    visitSeq,
    state: parentSession ? { fanout: { parentSessionId: parentSession.id } } : undefined,
  });
}

function recordDelegation(store, logger, ctx) {
  const { parent, child, worker, childKey, visitSeq, depWait, actor, identity } = ctx;
  try {
    const reason = ctx.args?.reason === null || ctx.args?.reason === undefined ? null : clampNote(ctx.args.reason, ctx.cfg.noteReasonLimit);
    const note = reason
      ? `delegated ${child.id} to ${worker}: ${reason}`
      : `delegated ${child.id} to ${worker}`;
    if (depWait) {
      store.event.append({
        itemId: parent.id, fromStatus: "blocked", toStatus: "blocked", kind: "deps.waiting",
        actor, note: `waiting on ${child.id}`,
      });
    } else {
      store.task.blockOnDeps({ id: parent.id, note, childId: child.id, actor });
    }
    logger?.info?.(`backlog: ${actor} delegated ${parent.id} -> ${child.id} (${worker})`);
    const fresh = store.task.get(parent.id);
    return ok(
      JSON.stringify({
        ok: true,
        parent: { id: fresh.id, status: fresh.status, assigned: fresh.assignee_agent },
        child: { id: child.id, status: child.status, assigned: child.assignee_agent, childKey, visitSeq },
      }),
      { status: "ok", taskId: parent.id, childId: child.id, agent: identity.agent }
    );
  } catch (e) {
    try { store.item.drop(child.id, { reason: "delegate failed", actor }); } catch { /* best effort */ }
    return err(`backlog_delegate failed: ${e?.message}`, "error", { taskId: parent.id });
  }
}

export function createDelegateTools({ store, logger }) {
  return {
    async backlog_delegate(args, identity, cfg) {
      const input = delegateInput(store, args, identity);
      if (input.error) return input.error;
      const ctx = { ...input, args, identity, cfg, actor: `${identity.harness}:${identity.agent}` };
      if (ctx.childKey) {
        const reused = delegateReuse(store, ctx);
        if (reused) return reused;
      }
      const gate = delegateGate(store, ctx);
      if (gate) return gate;
      ctx.parentSession = prepareDelegation(store, ctx);
      let child;
      try {
        child = delegateChild(store, ctx);
      } catch (e) {
        return err(`backlog_delegate failed: ${e?.message}`, "error", { taskId: ctx.parent.id });
      }

      ctx.child = child;
      const edge = addDep(store, ctx.parent.id, child.id);
      if (!edge.ok) {
        try { store.item.drop(child.id, { reason: "delegate failed", actor: ctx.actor }); } catch { /* best effort */ }
        return err(`backlog_delegate: dependency rejected: ${edge.code}`, "error", { taskId: ctx.parent.id });
      }
      return recordDelegation(store, logger, ctx);
    },
  };
}
