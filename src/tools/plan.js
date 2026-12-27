// plan.js — create and reshape the plan: plan, append, drop, restore.
// The write steps live in plan-steps.js; these methods orchestrate them and
// hold the rollback (the SQL deletes stay in the catch blocks they guard).
import { planInput, beginPlan, completePlan, planResult, appendInput, writeAppend } from "./plan-steps.js";
import { ok, err } from "./shared.js";

// Dropping is reversible, but it must never hide work someone has done:
// the guard covers every descendant, not just the row named in the call.
function dropGuard(store, id) {
  const tree = store.item.tree(id, { includeDeleted: true });
  const tasks = tree.filter((r) => r.kind === "task");
  const claimed = tasks.filter((t) => t.attempt_count > 0 || (t.status !== "backlog" && t.status !== "ready" && t.status !== "cancelled"));
  if (claimed.length > 0) {
    return {
      error: err(
        `${id} cannot be dropped: ${claimed.length} task(s) under it were already claimed (${claimed.map((t) => t.id).join(", ")}).`,
        "not_droppable",
        { id, tasks: claimed.map((t) => t.id) }
      ),
      tasks,
    };
  }
  return { tasks };
}

async function backlogPlan(store, logger, { args, identity }) {
      const input = planInput(args);
      if (input.error) return input.error;
      let epic = null;
      const createdIds = [];
      try {
        epic = beginPlan(store, identity, input, createdIds);
        const built = completePlan(store, logger, { identity, input, epic, createdIds });
        return planResult(store, logger, identity, built);
      } catch (e) {
        // The epic is the root; deleting it cascades everything written under it.
        if (epic?.id) {
          for (const id of createdIds) store.db.prepare("DELETE FROM item_events WHERE item_id=?").run(id);
          store.db.prepare("DELETE FROM items WHERE id=?").run(epic.id);
        }
        logger?.warn?.(`backlog_plan failed: ${e?.message}`);
        return err(`backlog_plan failed: ${e?.message}`, "error");
      }
}

async function backlogAppend(store, logger, { args, identity }) {
      const input = appendInput(store, args);
      if (input.error) return input.error;
      const ctx = { ...input, args, identity, created: { stories: [], tasks: [] }, idByKey: new Map(), actor: `${identity.harness}:${identity.agent}` };
      try {
        return writeAppend(store, logger, ctx);
      } catch (e) {
        for (const t of ctx.created.tasks) {
          store.db.prepare("DELETE FROM item_events WHERE item_id=?").run(t.id);
          store.db.prepare("DELETE FROM items WHERE id=?").run(t.id);
        }
        for (const st of ctx.created.stories) {
          store.db.prepare("DELETE FROM item_events WHERE item_id=?").run(st.id);
          store.db.prepare("DELETE FROM items WHERE id=?").run(st.id);
        }
        logger?.warn?.(`backlog_append failed: ${e?.message}`);
        return err(`backlog_append failed: ${e?.message}`, "error");
      }
}

async function backlogDrop(store, logger, { args, identity }) {
      const id = args?.id;
      if (!id) return err("backlog_drop: id is required", "rejected");
      const kind = store.itemKindOf(id);
      const row = kind ? store.item.get(id, { includeDeleted: true }) : null;
      if (!kind || !row) return err(`backlog_drop: not found: ${id}`, "not_found");
      const guard = dropGuard(store, id);
      if (guard.error) return guard.error;
      const { tree, tasks } = guard;
      try {
        const actor = `${identity.harness}:${identity.agent}`;
        const result = store.item.drop(id, { reason: args?.reason ?? null, actor });
        store.task.resumeDependencyWaits();
        logger?.info?.(`backlog: ${actor} dropped ${id} (${tasks.length} task(s), soft)`);
        return ok(JSON.stringify({ ok: true, dropped: { kind, id, reversible: true }, tasks: tasks.map((t) => t.id) }), {
          status: "ok", agentId: identity.agent, level: kind, id,
        });
      } catch (e) {
        logger?.warn?.(`backlog_drop failed: ${e?.message}`);
        return err(`backlog_drop failed: ${e?.message}`, "error");
      }
}

async function backlogRestore(store, logger, { args, identity }) {
      const id = args?.id;
      if (!id) return err("backlog_restore: id is required", "rejected");
      const kind = store.itemKindOf(id);
      const row = kind ? store.item.get(id, { includeDeleted: true }) : null;
      if (!kind || !row) return err(`backlog_restore: not found: ${id}`, "not_found");
      if ((row.deleted_at === null || row.deleted_at === undefined) && row.status !== "cancelled") {
        return err(`${id} is ${row.status}, not dropped.`, "not_dropped");
      }
      try {
        const actor = `${identity.harness}:${identity.agent}`;
        const tree = store.item.tree(id, { includeDeleted: true });
        // Restore top-down so a child never outlives its cancelled parent.
        for (const r of tree) {
          if ((r.deleted_at !== null && r.deleted_at !== undefined) || r.status === "cancelled") store.item.restore(r.id, { actor });
        }
        logger?.info?.(`backlog: ${actor} restored ${id} (${tree.filter((r) => r.kind === "task").length} task(s))`);
        return ok(JSON.stringify({ ok: true, restored: { kind, id }, tasks: tree.filter((r) => r.kind === "task").map((r) => r.id) }), {
          status: "ok", agentId: identity.agent, level: kind, id,
        });
  } catch (e) {
    logger?.warn?.(`backlog_restore failed: ${e?.message}`);
    return err(`backlog_restore failed: ${e?.message}`, "error");
  }
}

export function createPlanTools({ store, logger }) {
  return {
    backlog_plan: (args, identity, cfg) => backlogPlan(store, logger, { args, identity }),
    backlog_append: (args, identity, cfg) => backlogAppend(store, logger, { args, identity }),
    backlog_drop: (args, identity, cfg) => backlogDrop(store, logger, { args, identity }),
    backlog_restore: (args, identity, cfg) => backlogRestore(store, logger, { args, identity }),
  };
}
