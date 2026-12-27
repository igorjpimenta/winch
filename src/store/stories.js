// Story facade: a story belongs to an epic and fans out into tasks.

function storyCreate({ apis }, { epicId, title, description, acceptance, status, size, priority, assigned, tags, capabilities, assigneeHarness, id }) {
  if (!apis.epic.get(epicId)) throw new Error(`epic not found: ${epicId}`);
  return apis.item.create({
    id, kind: "story", parentId: epicId, title, description, acceptance,
    status, size, priority, tags, capabilities,
    assigneeAgent: assigned ?? null,
    assigneeHarness: assigned ? assigneeHarness : null,
    emit: false,
  });
}

function storyGet({ apis }, id) {
  const row = apis.item.get(id);
  return row?.kind === "story" ? row : null;
}

function storyList({ apis }, { epicId, status, assigned, assignedHarness } = {}) {
  return apis.item.list({ kind: "story", parentId: epicId, status, assigned, assignedHarness });
}

function storyUpdate({ apis }, id, patch) {
  const existing = apis.story.get(id);
  if (!existing) throw new Error(`story not found: ${id}`);
  const next = { ...patch };
  if (patch.assignee_harness !== undefined) next.assigneeHarness = patch.assignee_harness;
  if (patch.assigned !== undefined) next.assigneeAgent = patch.assigned ?? null;
  return apis.item.update(id, next);
}

function storyDelete({ db }, id) {
  const r = db.prepare("DELETE FROM items WHERE id=? AND kind='story'").run(id);
  return r.changes > 0;
}

export function createStoryApi({ core, apis }) {
  const ctx = { db: core.db, apis };
  return {
    create: (opts = {}) => storyCreate(ctx, opts),
    get: (id) => storyGet(ctx, id),
    list: (opts = {}) => storyList(ctx, opts),
    update: (id, patch) => storyUpdate(ctx, id, patch),
    delete: (id) => storyDelete(ctx, id),
  };
}
