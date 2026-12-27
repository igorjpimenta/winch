// The recursive item tree: create/get/list/tree/update, soft drop/restore,
// and tags. Facades (epic/story/task) add domain rules on top. Write paths
// live in items-write.js, kind lookups in item-kind.js, drop/restore below.

import { itemCreate, itemUpdate } from "./items-write.js";
import { itemKindOf } from "./item-kind.js";

function itemByChild(core, parentId, childKey, visitSeq = 0) {
  const row = core.db.prepare(`${core.ITEM_SELECT} WHERE i.parent_id=? AND i.child_key=? AND i.visit_seq=? AND s.deleted_at IS NULL`)
    .get(parentId, childKey, visitSeq);
  return row ? core.decorate(row) : null;
}

function itemChildren(core, id) {
  return core.db.prepare(`${core.ITEM_SELECT} WHERE i.parent_id=? AND s.deleted_at IS NULL ORDER BY i.created_at ASC`)
    .all(id).map((r) => core.decorate(r));
}

function itemTree(ctx, id, { includeDeleted = false } = {}) {
  const rows = ctx.core.db.prepare(`
    WITH RECURSIVE down(id, depth) AS (
      SELECT id, 0 FROM items WHERE id=?
      UNION ALL
      SELECT i.id, down.depth + 1 FROM items i JOIN down ON i.parent_id = down.id WHERE down.depth < 64
    )
    SELECT i.id FROM down JOIN items i ON i.id=down.id ORDER BY down.depth ASC
  `).all(id);
  return rows.map((r) => ctx.core.getRow(r.id, { includeDeleted })).filter(Boolean);
}

export function itemAddTags(core, id, tags, source = "assign") {
  for (const tag of tags ?? []) {
    core.db.prepare("INSERT OR IGNORE INTO item_tags(item_id, tag, source, created_at) VALUES (?, ?, ?, ?)")
      .run(id, String(tag), source, core.now());
  }
}

function dropRows(ctx, rows, { actor, note, t }) {
  for (const r of [...rows.descendants, rows.row]) {
    const fresh = ctx.core.getRow(r.id, { includeDeleted: true });
    if (!fresh || (fresh.deleted_at !== null && fresh.deleted_at !== undefined)) continue;
    ctx.core.db.prepare(`
      UPDATE item_state SET revision=revision+1, status='cancelled',
                            state_json=json_set(state_json, '$.priorStatus', status),
                            deleted_at=?, closed_at=?, updated_at=?
       WHERE item_id=?
    `).run(t, t, t, r.id);
    ctx.core.appendEvent({
      itemId: r.id,
      fromStatus: fresh.status,
      toStatus: "cancelled",
      kind: r.kind === "task" ? "task.dropped" : `${r.kind}.cancelled`,
      actor, note, at: t,
    });
  }
}

function itemDrop(ctx, id, { reason = null, actor = null, at = null } = {}) {
  const row = ctx.core.getRow(id, { includeDeleted: true });
  if (!row) return null;
  const descendants = ctx.api.tree(id, { includeDeleted: true }).filter((r) => r.id !== id);
  const claimed = descendants.filter((r) => r.kind === "task" && (r.attempt_count > 0 || (r.status !== "backlog" && r.status !== "ready")));
  const t = at ?? ctx.core.now();
  const note = reason ? `dropped: ${String(reason).slice(0, 160)}` : `dropped with ${row.kind}`;
  ctx.core.db.exec("BEGIN IMMEDIATE");
  try {
    dropRows(ctx, { row, descendants }, { actor, note, t });
    ctx.core.db.exec("COMMIT");
  } catch (err) {
    ctx.core.db.exec("ROLLBACK");
    throw err;
  }
  return { row, descendants, claimed, at: t };
}

function restoreRows(ctx, id, row, { status, actor, t }) {
  ctx.core.db.prepare(`
    UPDATE item_state SET revision=revision+1, status=?,
                          state_json=json_remove(state_json, '$.priorStatus'),
                          deleted_at=NULL, closed_at=NULL, updated_at=?
     WHERE item_id=?
  `).run(status, t, id);
  ctx.core.appendEvent({
    itemId: id, fromStatus: row.status, toStatus: status,
    kind: row.kind === "task" ? "task.restored" : `${row.kind}.restored`,
    actor, note: "restored", at: t,
  });
}

function itemRestore(ctx, id, { actor = null, at = null } = {}) {
  const row = ctx.core.getRow(id, { includeDeleted: true });
  if (!row) return null;
  const t = at ?? ctx.core.now();
  const state = row.state_json && typeof row.state_json === "object" ? row.state_json : ctx.core.jsonIn(row.state_json);
  const prior = state?.priorStatus;
  const status = prior && ctx.core.STATUSES_BY_KIND[row.kind].includes(prior) ? prior : ctx.core.DEFAULT_STATUS[row.kind];
  ctx.core.db.exec("BEGIN IMMEDIATE");
  try {
    restoreRows(ctx, id, row, { status, actor, t });
    ctx.core.db.exec("COMMIT");
  } catch (err) {
    ctx.core.db.exec("ROLLBACK");
    throw err;
  }
  return ctx.api.get(id);
}

export function createItemApi({ core, apis }) {
  const ctx = { core, apis };
  const itemApi = {
    create: (input = {}) => itemCreate(ctx, input),
    get: (id, opts = {}) => core.getRow(id, opts),
    byChild: (parentId, childKey, visitSeq = 0) => itemByChild(core, parentId, childKey, visitSeq),
    list: (opts = {}) => core.listRows(opts),
    children: (id) => itemChildren(core, id),
    tree: (id, opts = {}) => itemTree(ctx, id, opts),
    update: (id, patch = {}) => itemUpdate(ctx, id, patch),
    drop: (id, opts = {}) => itemDrop(ctx, id, opts),
    restore: (id, opts = {}) => itemRestore(ctx, id, opts),
    kindOf: (id) => itemKindOf(core.db, id),
    addTags: (id, tags, source = "assign") => itemAddTags(core, id, tags, source),
  };
  ctx.api = itemApi;
  return itemApi;
}
