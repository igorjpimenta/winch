// read.js — one read tool, any level: epic, story or task. The row's `kind`
// selects the level.
import { depsResolved } from "../store/deps/policy.js";
import { ok, err, collectStoryArtifacts, renderReceiverPrompt } from "./shared.js";

function epicPayload(store, { id, identity }) {
  const epic = store.epic.get(id);
  const stories = store.item.list({ kind: "story", parentId: epic.id }).map((s) => ({
    id: s.id, title: s.title, description: s.description ?? null, acceptance: s.acceptance ?? null,
    status: s.status, priority: s.priority,
    tasks: store.item.tree(s.id).filter((r) => r.kind === "task").map(taskView(store)),
  }));
  const all = stories.flatMap((s) => s.tasks);
  const count = (st) => all.filter((t) => t.status === st).length;
  return ok(
    JSON.stringify({
      level: "epic",
      epic: { id: epic.id, title: epic.title, description: epic.description, acceptance: epic.acceptance, status: epic.status, priority: epic.priority },
      stories,
      summary: { tasks: all.length, backlog: count("backlog"), ready: count("ready"), in_progress: count("in_progress"), blocked: count("blocked"), review: count("review"), done: count("done"), cancelled: count("cancelled") },
    }),
    { status: "ok", agentId: identity.agent, level: "epic", id: epic.id }
  );
}

function storyPayload(store, { id, identity }) {
  const story = store.story.get(id);
  const epic = story.epic_id ? store.epic.get(story.epic_id) : null;
  return ok(
    JSON.stringify({
      level: "story",
      story: { id: story.id, title: story.title, description: story.description, acceptance: story.acceptance, status: story.status, priority: story.priority },
      epic: epic ? { id: epic.id, title: epic.title, acceptance: epic.acceptance, status: epic.status } : null,
      tasks: store.item.tree(story.id).filter((r) => r.kind === "task").map(taskView(store)),
      artifacts: collectStoryArtifacts(store, story.id),
    }),
    { status: "ok", agentId: identity.agent, level: "story", id: story.id }
  );
}

// One shape for every task row in a parent's tree; artifacts come from the
// same collector the claim handoff uses.
function taskView(store) {
  return (t) => ({
    id: t.id,
    title: t.title,
    description: t.description ?? null,
    status: t.status,
    assigned: t.assignee_agent ?? null,
    tags: t.tags?.length ? t.tags : null,
    result_summary: t.result_summary ?? null,
    artifacts: store.artifact.listFor(t.id).map((a) => a.uri),
  });
}

// What keeps a task from being claimable right now: status, containers,
// dependencies and capability tags.
function taskBlockers(store, { task, story, epic, args, identity }) {
  const blockers = [];
  const requiredTags = Array.isArray(task.tags) && task.tags.length > 0
    ? task.tags
    : Array.isArray(story?.tags) && story.tags.length > 0 ? story.tags : [];
  if (task.status !== "ready") blockers.push(`task is ${task.status}`);
  if (!story) blockers.push("story missing");
  else if (story.status !== "ready" && story.status !== "in_progress") blockers.push(`story is ${story.status}`);
  if (!epic) blockers.push("epic missing");
  if (!depsResolved(store, task.id)) blockers.push("task dependencies unresolved");
  if (task.assignee_agent !== identity.agent) blockers.push(`assigned to ${task.assignee_agent ?? "nobody"}`);
  const offered = Array.isArray(args?.capabilities) ? args.capabilities : [];
  if (offered.length > 0 && requiredTags.length > 0 && !offered.some((c) => requiredTags.includes(c))) {
    blockers.push(`requires [${requiredTags.join(", ")}]`);
  }
  return { blockers, requiredTags };
}

function taskPayload(store, { id, identity, args }) {
  const task = store.task.get(id);
  const story = task.story_id ? store.story.get(task.story_id) : null;
  const epic = task.epic_id ? store.epic.get(task.epic_id) : null;
  const artifacts = story ? collectStoryArtifacts(store, story.id) : [];
  const { blockers, requiredTags } = taskBlockers(store, { task, story, epic, args, identity });
  const deps = store.dep.listOutgoing(task.id).map((e) => {
    const item = store.item.get(e.to_id);
    return { kind: e.to_kind, id: e.to_id, status: item?.status ?? null };
  });
  return ok(
    JSON.stringify({
      level: "task",
      task,
      story: story ? { id: story.id, title: story.title, description: story.description, acceptance: story.acceptance, status: story.status, priority: story.priority } : null,
      epic: epic ? { id: epic.id, title: epic.title, description: epic.description, acceptance: epic.acceptance, status: epic.status, priority: epic.priority } : null,
      artifacts,
      dependencies: deps,
      readiness: { ready: blockers.length === 0, blockers, requiresTags: requiredTags, assignedTo: task.assignee_agent ?? null },
      recentEvents: store.event.listFor(task.id).slice(-10).map((e) => ({ id: e.id, kind: e.kind, actor: e.actor, note: e.note, at: e.created_at })).reverse(),
      brief: story ? renderReceiverPrompt({ task, story, epic, artifacts }) : null,
    }),
    { status: "ok", agentId: identity.agent, level: "task", id: task.id }
  );
}

export function createReadTools({ store, logger }) {
  return {
    async backlog_get(args, identity, cfg) {
      const id = args?.id;
      if (!id) return err("backlog_get: id is required", "rejected");
      try {
        const kind = store.itemKindOf(id);
        if (!kind) return err(`backlog_get: not found: ${id}`, "not_found");
        if (kind === "epic") return epicPayload(store, { id, identity });
        if (kind === "story") return storyPayload(store, { id, identity });
        return taskPayload(store, { id, identity, args });
      } catch (e) {
        logger?.warn?.(`backlog_get failed: ${e?.message}`);
        return err(`backlog_get failed: ${e?.message}`, "error");
      }
    },
  };
}
