// plan-steps.js — the write path behind plan/append/drop: input validation,
// row creation with rollback bookkeeping, dependency linking and warnings.
// The tool methods in plan.js orchestrate; every step here either returns a
// refusal or leaves the store untouched.

import { addDep } from "../store/deps/policy.js";
import { validateDeclarations } from "../capabilities/index.js";
import { ok, err, noSubscriptionWarning, capabilityWarning, warningFields } from "./shared.js";
function planFlat(args) {
  const storiesIn = args?.stories;
  const flat = [];
  storiesIn.forEach((s, si) => {
    (s?.tasks ?? []).forEach((t, ti) => {
      flat.push({ storyIndex: si, taskIndex: ti, key: t?.key ?? `s${si}t${ti}`, dependsOn: t?.dependsOn ?? [], title: t?.title });
    });
  });
  const keyIndex = new Map();
  for (let i = 0; i < flat.length; i++) {
    if (keyIndex.has(flat[i].key)) return { error: err(`backlog_plan: duplicate task key: ${flat[i].key}`, "rejected") };
    keyIndex.set(flat[i].key, i);
  }
  for (const item of flat) {
    for (const dep of item.dependsOn) {
      if (!keyIndex.has(dep)) return { error: err(`backlog_plan: unknown dependsOn key: ${dep} (in ${item.key})`, "rejected") };
      if (keyIndex.get(dep) >= keyIndex.get(item.key)) {
        return { error: err(`backlog_plan: dependsOn must point backward: ${item.key} -> ${dep}`, "rejected") };
      }
    }
  }
  return { flat };
}

// A declaration is checked before the first row: an unknown name would
// leave a task that can never be assigned. Stories declare for their
// tasks, so the kind that must accept the capability is `task`.
function declaredCapabilitiesError(storiesIn) {
  try {
    for (const s of storiesIn) {
      validateDeclarations("task", s?.capabilities);
      for (const t of s?.tasks ?? []) validateDeclarations("task", t?.capabilities);
    }
  } catch (e) {
    return err(`backlog_plan: ${e?.message}`, "rejected");
  }
  return null;
}

export function planInput(args) {
  const epicIn = args?.epic;
  const storiesIn = args?.stories;
  if (!epicIn?.title || !Array.isArray(storiesIn) || storiesIn.length === 0) {
    return { error: err("backlog_plan: epic.title and at least one story are required", "rejected") };
  }
  const declared = declaredCapabilitiesError(storiesIn);
  if (declared) return { error: declared };
  // Validate keys and dependency direction before writing anything:
  // backward-only edges make the plan acyclic without a graph search,
  // and a bad key must not leave half a plan behind.
  const { flat, error } = planFlat(args);
  if (error) return { error };
  return { epicIn, storiesIn, flat };
}

export function beginPlan(store, identity, { epicIn }, createdIds) {
  const epic = store.epic.create({
    title: epicIn.title,
    description: epicIn.description,
    acceptance: epicIn.acceptance,
    status: "backlog",
    priority: epicIn.priority ?? 50,
    createdBy: identity.agent,
  });
  createdIds.push(epic.id);
  return epic;
}

function planTaskRow(store, { story, s, t, ti, si }, createdIds) {
  const key = t.key ?? `s${si}t${ti}`;
  const task = store.task.create({
    storyId: story.id,
    title: t.title,
    description: t.description,
    status: "backlog",
    executionKind: t.executionKind ?? "manual",
    executionArgs: t.executionArgs,
    tags: t.tags ?? s.tags,
    capabilities: t.capabilities ?? s.capabilities,
  });
  createdIds.push(task.id);
  return { key, task };
}

function storyRows(store, identity, epic, { storiesIn }, createdIds) {
  const idByKey = new Map();
  const stories = storiesIn.map((s, si) => {
    const story = store.story.create({
      epicId: epic.id,
      title: s.title,
      description: s.description,
      acceptance: s.acceptance,
      status: "backlog",
      priority: s.priority ?? epic.priority,
      tags: s.tags,
      capabilities: s.capabilities,
    });
    createdIds.push(story.id);
    const tasks = (s.tasks ?? []).map((t, ti) => {
      const { key, task } = planTaskRow(store, { story, s, t, ti, si }, createdIds);
      idByKey.set(key, task.id);
      return { id: task.id, key, title: task.title, capabilities: task.capabilities_declared };
    });
    return { id: story.id, title: story.title, acceptance: story.acceptance ?? null, tasks };
  });
  return { stories, idByKey };
}

function linkPlanDeps(store, { flat }, idByKey) {
  let dependencies = 0;
  for (const item of flat) {
    for (const dep of item.dependsOn) {
      const res = addDep(store, idByKey.get(item.key), idByKey.get(dep));
      if (!res.ok) throw new Error(`dependency ${item.key} -> ${dep} rejected: ${res.code}`);
      dependencies++;
    }
  }
  return dependencies;
}

export function completePlan(store, logger, ctx) {
  const { identity, input, epic, createdIds } = ctx;
  const { stories, idByKey } = storyRows(store, identity, epic, input, createdIds);
  const dependencies = linkPlanDeps(store, input, idByKey);
  logger?.info?.(`backlog: ${identity.harness}:${identity.agent} planned ${epic.id} (${input.flat.length} tasks)`);
  return { epic, stories, flat: input.flat, dependencies };
}

// Unbound is the expected state between plan and the operator's
// bind; only a declaration that can never be met is a warning.
function unmetCapabilities(store, ids) {
  const unmet = [];
  const seen = new Set();
  for (const id of ids) {
    for (const m of store.capability.unmet(id)) {
      const key = `${m.name}:${m.reason}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (m.reason !== "unbound") unmet.push(m);
    }
  }
  return unmet;
}

export function planResult(store, logger, identity, built) {
  const ids = built.stories.flatMap((s) => s.tasks.map((t) => t.id));
  const warnings = warningFields([noSubscriptionWarning(store), capabilityWarning(unmetCapabilities(store, ids))]);
  for (const w of warnings.warnings ?? (warnings.warning ? [warnings.warning] : [])) {
    logger?.warn?.(`backlog: ${w.message}`);
  }
  return ok(
    JSON.stringify({ epic: { id: built.epic.id, title: built.epic.title }, stories: built.stories, dependencies: built.dependencies, ...warnings }),
    { status: "ok", agentId: identity.agent, epicId: built.epic.id, tasks: built.flat.length, ...warnings }
  );
}

export function appendInput(store, args) {
  let epic = args?.epicId ? store.epic.get(args.epicId) : null;
  const story = args?.storyId ? store.story.get(args.storyId) : null;
  if (args?.epicId && !epic) return { error: err(`backlog_append: epic not found: ${args.epicId}`, "not_found") };
  if (args?.storyId && !story) return { error: err(`backlog_append: story not found: ${args.storyId}`, "not_found") };
  if (story && !epic) epic = store.epic.get(story.epic_id) ?? null;
  if (epic && story && story.epic_id !== epic.id) {
    return { error: err(`backlog_append: story ${story.id} does not belong to epic ${epic.id}`, "rejected") };
  }
  if (args?.stories?.length && !epic) return { error: err("backlog_append: epicId is required to add stories", "rejected") };
  if (args?.tasks?.length && !story) return { error: err("backlog_append: storyId is required to add tasks", "rejected") };
  if (!args?.stories?.length && !args?.tasks?.length) {
    return { error: err("backlog_append: pass stories[] or tasks[]", "rejected") };
  }
  const declared = appendDeclarationError(args);
  if (declared) return { error: declared };
  // Appending after a close is a review finding: reopen the containers so
  // the new work can actually be claimed.
  if (epic && (epic.status === "done" || epic.status === "cancelled")) {
    store.epic.update(epic.id, { status: "in_progress" });
  }
  if (story && (story.status === "done" || story.status === "cancelled")) {
    store.story.update(story.id, { status: story.assignee_agent ? "ready" : "backlog" });
  }
  return { epic, story };
}

function appendDeclarationError(args) {
  try {
    for (const st of args.stories ?? []) {
      validateDeclarations("task", st?.capabilities);
      for (const t of st?.tasks ?? []) validateDeclarations("task", t?.capabilities);
    }
    for (const t of args.tasks ?? []) validateDeclarations("task", t?.capabilities);
  } catch (e) {
    return err(`backlog_append: ${e?.message}`, "rejected");
  }
  return null;
}

export function queueAppendRows(store, args, ctx) {
  (args.stories ?? []).forEach((st, si) => {
    if (!st?.title) throw new Error("every story needs a title");
    const row = store.story.create({
      epicId: ctx.epic.id,
      title: st.title,
      description: st.description,
      acceptance: st.acceptance,
      status: "backlog",
      priority: st.priority ?? ctx.epic.priority,
      tags: st.tags,
      capabilities: st.capabilities,
    });
    ctx.created.stories.push({ id: row.id, title: row.title });
    (st.tasks ?? []).forEach((t, ti) => {
      if (!t?.title) throw new Error("every task needs a title");
      const key = t.key ?? `s${si}t${ti}`;
      if (ctx.idByKey.has(key)) throw new Error(`duplicate key: ${key}`);
      ctx.idByKey.set(key, { task: null, deferred: { storyId: row.id, t, si, ti } });
    });
  });
  (args.tasks ?? []).forEach((t, i) => {
    if (!t?.title) throw new Error("every task needs a title");
    const key = t.key ?? `a${i}`;
    if (ctx.idByKey.has(key)) throw new Error(`duplicate key: ${key}`);
    ctx.idByKey.set(key, { task: null, deferred: { storyId: ctx.story.id, t, si: -1, ti: i } });
  });
}

// Create every task after the stories exist, then resolve edges, so a
// bad dependency key rolls the whole call back instead of half-writing.
export function createAppendTasks(store, identity, ctx) {
  for (const [key, entry] of ctx.idByKey) {
    const { storyId, t } = entry.deferred;
    const parent = store.story.get(storyId);
    const row = store.task.create({
      storyId,
      title: t.title,
      description: t.description,
      status: "backlog",
      executionKind: t.executionKind ?? "manual",
      executionArgs: t.executionArgs,
      tags: t.tags ?? parent?.tags,
      capabilities: t.capabilities ?? parent?.capabilities_declared,
      assigned: t.assigned ?? null,
      assigneeHarness: t.assigned ? identity.harness : null,
    });
    entry.task = row;
    ctx.created.tasks.push({
      id: row.id, key, title: row.title, storyId, status: row.status,
      assigned: row.assignee_agent, capabilities: row.capabilities_declared,
    });
  }
}

export function linkAppendDeps(store, ctx) {
  for (const [key, entry] of ctx.idByKey) {
    for (const dep of entry.deferred.t.dependsOn ?? []) {
      const target = ctx.idByKey.get(dep)?.task?.id ?? (store.itemKindOf(dep) ? dep : null);
      if (!target) throw new Error(`unknown dependsOn: ${dep}`);
      const res = addDep(store, entry.task.id, target);
      if (!res.ok) throw new Error(`dependency ${key} -> ${dep} rejected: ${res.code}`);
    }
  }
}

// task.appended tells a dispatcher this work arrived after the plan;
// task.created (from plan) stays planner noise.
export function appendTaskEvents(store, ctx) {
  for (const t of ctx.created.tasks) {
    store.event.append({
      itemId: t.id, fromStatus: t.status, toStatus: t.status, kind: "task.appended",
      actor: ctx.actor, note: t.title.slice(0, 120),
    });
  }
}

export function appendResult(store, logger, ctx) {
  const warnings = warningFields([capabilityWarning(unmetCapabilities(store, ctx.created.tasks.map((t) => t.id)))]);
  for (const w of warnings.warnings ?? (warnings.warning ? [warnings.warning] : [])) {
    logger?.warn?.(`backlog: ${w.message}`);
  }
  return ok(
    JSON.stringify({ ok: true, epicId: ctx.epic?.id ?? null, stories: ctx.created.stories, tasks: ctx.created.tasks, ...warnings }),
    { status: "ok", agentId: ctx.identity.agent, stories: ctx.created.stories.length, tasks: ctx.created.tasks.length, ...warnings }
  );
}

export function writeAppend(store, logger, ctx) {
  queueAppendRows(store, ctx.args, ctx);
  createAppendTasks(store, ctx.identity, ctx);
  linkAppendDeps(store, ctx);
  appendTaskEvents(store, ctx);
  return appendResult(store, logger, ctx);
}
