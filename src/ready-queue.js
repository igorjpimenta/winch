// ready-queue.js — compute "what's ready to work on" for a given agent.

import { depsResolved } from "./deps.js";
import { HUMAN_AGENT, HUMAN_HARNESS } from "./reserved.js";

function effectiveTags(task, story) {
  if (Array.isArray(task.tags) && task.tags.length > 0) return task.tags;
  if (Array.isArray(story?.tags) && story.tags.length > 0) return story.tags;
  return [];
}

function capMatch(required, offered) {
  if (!required || required.length === 0) return true; // no requirement = open
  if (!offered || offered.length === 0) return false;
  return required.some((r) => offered.includes(r));
}

/**
 * Return ready tasks, ordered by composite priority.
 *
 * @param {{agentId?: string, harness?: string, capabilities?: string[], limit?: number}} opts
 */
export function readyTasks(store, opts = {}) {
  const { agentId, harness, capabilities, limit, ignoreCapabilities = false, includeHuman = false } = opts;
  const candidates = store.item.list({ kind: "task", status: "ready" });
  const ready = [];
  for (const task of candidates) {
    const story = task.story_id ? store.item.get(task.story_id) : null;
    if (!story) continue;
    if (story.status !== "ready" && story.status !== "in_progress") continue;
    const epic = task.epic_id ? store.item.get(task.epic_id) : null;
    if (!epic) continue;
    // Human work is ready for a person, never for a dispatcher's wake list.
    if (!includeHuman
        && (task.assignee_agent === HUMAN_AGENT || task.assignee_harness === HUMAN_HARNESS)) continue;
    if (agentId && task.assignee_agent !== agentId) continue;
    // A named harness binds even without an agent: the caller asked for work
    // this harness can run, and another harness's rows would eat its limit.
    if (harness && task.assignee_harness !== harness) continue;
    const required = effectiveTags(task, story);
    if (!ignoreCapabilities && !capMatch(required, capabilities)) continue;
    if (!depsResolved(store, task.id)) continue;
    if (!depsResolved(store, story.id)) continue;
    if (!depsResolved(store, epic.id)) continue;
    ready.push({
      task,
      story,
      epic,
      composite: [task.assignee_agent === agentId ? 1 : 0, story.priority, epic.priority, -task.created_at],
    });
  }
  ready.sort((a, b) => {
    for (let i = 0; i < a.composite.length; i++) {
      if (a.composite[i] !== b.composite[i]) return b.composite[i] - a.composite[i];
    }
    return 0;
  });
  return (limit && limit > 0) ? ready.slice(0, limit) : ready;
}

/**
 * Return the single next-best ready task for an agent, or null. Read-only.
 */
export function nextReadyTask(store, opts = {}) {
  const list = readyTasks(store, { ...opts, limit: 1 });
  return list[0] ?? null;
}
