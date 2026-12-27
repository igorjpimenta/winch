// Kind lookup for the recursive item tree. A leaf on purpose: read paths in
// capabilities need an item's kind without importing the whole item API.

export function itemKindOf(db, id) {
  const r = db.prepare("SELECT kind FROM items WHERE id=?").get(id);
  return r?.kind ?? null;
}
