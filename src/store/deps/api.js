// Edges between items. The primary key includes `kind`, so another edge kind
// needs no migration.

function depRow(r) {
  return r ? {
    from_id: r.from_item_id, from_kind: r.from_kind,
    to_id: r.to_item_id, to_kind: r.to_kind,
    created_at: r.created_at, kind: r.kind,
  } : null;
}

function depAddRaw({ db, now }, { fromId, toId, kind = "depends_on" }) {
  db.prepare(`
    INSERT INTO item_edges(from_item_id, to_item_id, kind, created_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(from_item_id, to_item_id, kind) DO NOTHING
  `).run(fromId, toId, kind, now());
  return depGet({ db, now }, fromId, toId);
}

function depGet({ db }, fromId, toId) {
  const r = db.prepare(`
    SELECT e.from_item_id, e.to_item_id, e.kind, e.created_at,
           fi.kind AS from_kind, ti.kind AS to_kind
      FROM item_edges e
      JOIN items fi ON fi.id=e.from_item_id
      JOIN items ti ON ti.id=e.to_item_id
     WHERE e.from_item_id=? AND e.to_item_id=?
  `).get(fromId, toId);
  return depRow(r);
}

function depRemove({ db }, { fromId, toId }) {
  const r = db.prepare("DELETE FROM item_edges WHERE from_item_id=? AND to_item_id=?").run(fromId, toId);
  return r.changes > 0;
}

function depListOutgoing({ db }, fromId) {
  return db.prepare(`
    SELECT e.from_item_id, e.to_item_id, e.kind, e.created_at,
           fi.kind AS from_kind, ti.kind AS to_kind
      FROM item_edges e
      JOIN items fi ON fi.id=e.from_item_id
      JOIN items ti ON ti.id=e.to_item_id
     WHERE e.from_item_id=?
  `).all(fromId).map(depRow);
}

function depListIncoming({ db }, toId) {
  return db.prepare(`
    SELECT e.from_item_id, e.to_item_id, e.kind, e.created_at,
           fi.kind AS from_kind, ti.kind AS to_kind
      FROM item_edges e
      JOIN items fi ON fi.id=e.from_item_id
      JOIN items ti ON ti.id=e.to_item_id
     WHERE e.to_item_id=?
  `).all(toId).map(depRow);
}

function depAll({ db }) {
  return db.prepare("SELECT * FROM item_edges").all();
}

export function createDepApi({ core }) {
  return {
    addRaw: (opts) => depAddRaw(core, opts),
    get: (fromId, toId) => depGet(core, fromId, toId),
    remove: (opts) => depRemove(core, opts),
    listOutgoing: (fromId) => depListOutgoing(core, fromId),
    listIncoming: (toId) => depListIncoming(core, toId),
    all: () => depAll(core),
  };
}
