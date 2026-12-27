import test from "node:test";
import assert from "node:assert/strict";
import { makeStore, seedHierarchy } from "./_helpers.js";
import { markCheckoutReady } from "../../../../src/store/repo.js";

function seedCheckout(store, task) {
  const ws = store.workspace.ensure(task.id);
  store.db.prepare(`
    INSERT INTO repos(id, url, git_dir, state, error, last_fetch_at, created_at, updated_at)
    VALUES ('repo-1', 'https://example.com/a.git', '/tmp/repo-1.git', 'ready', NULL, NULL, 100, 100)
  `).run();
  store.db.prepare(`
    INSERT INTO repo_checkouts(id, workspace_id, repo_id, path, branch, base, state, error, created_at, updated_at)
    VALUES ('chk-1', ?, 'repo-1', '/tmp/chk-1', 'winch/t1', 'main', 'failed', 'boom', 100, 100)
  `).run(ws.id);
}

test("markCheckoutReady clears the error and stamps state and updated_at", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);
  seedCheckout(store, task);

  markCheckoutReady(store.db, "chk-1", 900);

  const row = store.db.prepare("SELECT state, error, updated_at FROM repo_checkouts WHERE id='chk-1'").get();
  assert.deepEqual(row, { state: "ready", error: null, updated_at: 900 });
});
