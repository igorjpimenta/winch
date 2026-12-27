// Checkout lifecycle for the repo capability's per-item table. The capability
// orchestrates the git work and picks the moment; the row writes live here so
// the repo_checkouts SQL stays in the store layer.

export function markCheckoutReady(db, id, at) {
  db.prepare("UPDATE repo_checkouts SET state='ready', error=NULL, updated_at=? WHERE id=?").run(at, id);
}
