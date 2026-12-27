// The worktree is inside the workspace directory, so the dependency is
// structural: without a workspace row there is no path to own and
// `workspace.drop` would delete the tree out from under the row.
function owningWorkspace({ workspace, settings, itemId }) {
  if (!settings.enabled("workspace")) throw new Error("repo: workspace is off — repo cannot exist without it");
  const row = workspace.ensure(itemId);
  if (!row) throw new Error(`repo: no workspace for ${itemId}`);
  return row;
}

export function createRepoScope({ db, workspace, settings }) {
  // A story binds its tasks, an epic the tasks under its stories. `--item` is
  // the same function with one element, so the bulk path cannot diverge.
  function taskIds({ itemId, storyId, epicId } = {}) {
    if (itemId) return [itemId];
    if (storyId) {
      const story = db.prepare("SELECT kind FROM items WHERE id=?").get(storyId);
      if (!story) throw new Error(`repo: item not found: ${storyId}`);
      if (story.kind !== "story") throw new Error(`repo: --story takes a story, not a ${story.kind}`);
      return db.prepare("SELECT id FROM items WHERE parent_id=? AND kind='task' ORDER BY id").all(storyId).map((r) => r.id);
    }
    if (epicId) {
      const epic = db.prepare("SELECT kind FROM items WHERE id=?").get(epicId);
      if (!epic) throw new Error(`repo: item not found: ${epicId}`);
      if (epic.kind !== "epic") throw new Error(`repo: --epic takes an epic, not a ${epic.kind}`);
      return db.prepare(`
        SELECT id FROM items
         WHERE kind='task' AND parent_id IN (SELECT id FROM items WHERE parent_id=? AND kind='story')
         ORDER BY id
      `).all(epicId).map((r) => r.id);
    }
    throw new Error("repo: one of --item, --story or --epic is required");
  }

  return { owningWorkspace: (itemId) => owningWorkspace({ workspace, settings, itemId }), taskIds };
}
