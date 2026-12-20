import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {
  workspacePathFor,
  createWorkspaceSettings,
} from "../../../../../src/capabilities/workspace/settings.js";
import { jsonIn } from "../../../../../src/store/core.js";
import { makeStore } from "../../store/_helpers.js";

function settingsFor(t, defaultRoot = "/default/root") {
  const store = makeStore(t);
  const settings = createWorkspaceSettings({ db: store.db, jsonIn, defaultRoot });
  return { store, settings };
}

test("workspacePathFor folds separators and traversal into one safe basename", () => {
  assert.equal(workspacePathFor("/srv/root", "TASK-1"), path.join("/srv/root", "TASK-1"));
  assert.equal(workspacePathFor("/srv/root", "a/b/c"), path.join("/srv/root", "a_b_c"));
  assert.equal(workspacePathFor("/srv/root", "../escape"), path.join("/srv/root", ".._escape"));
  assert.equal(workspacePathFor("/srv/root", "a b\tc"), path.join("/srv/root", "a_b_c"));
  const folded = workspacePathFor("/srv/root", "../../etc/passwd");
  const samePath = (a, b) => a.split(path.sep).join("/") === b.split(path.sep).join("/");
  assert.ok(samePath(path.dirname(folded), "/srv/root"), path.dirname(folded));
  assert.equal(path.basename(folded), ".._.._etc_passwd");
});

test("workspacePathFor names an empty id workspace and folds all-unsafe ids", () => {
  assert.equal(workspacePathFor("/srv/root", ""), path.join("/srv/root", "workspace"));
  assert.equal(workspacePathFor("/srv/root", "///"), path.join("/srv/root", "_"));
  assert.equal(workspacePathFor("/srv/root", " "), path.join("/srv/root", "_"));
  assert.equal(workspacePathFor("/srv/root", 42), path.join("/srv/root", "42"));
});

test("validate accepts only the known keys with well-formed values", () => {
  const { settings } = settingsFor(test);

  assert.doesNotThrow(() => settings.validate({}));
  assert.doesNotThrow(() => settings.validate({ root: "/srv/workspaces", retentionMs: 0 }));
  assert.doesNotThrow(() => settings.validate({ retentionMs: 60000 }));

  assert.throws(() => settings.validate(null), /config must be an object/);
  assert.throws(() => settings.validate([]), /config must be an object/);
  assert.throws(() => settings.validate("root"), /config must be an object/);
  assert.throws(() => settings.validate({ rooot: "/tmp/x" }), /unknown config key: rooot/);
  assert.throws(() => settings.validate({ root: "" }), /config.root must be a non-empty string/);
  assert.throws(() => settings.validate({ root: "   " }), /config.root must be a non-empty string/);
  assert.throws(() => settings.validate({ root: 7 }), /config.root must be a non-empty string/);
  assert.throws(() => settings.validate({ root: "relative/dir" }), /config.root must be absolute/);
  assert.throws(() => settings.validate({ retentionMs: -1 }), /non-negative integer/);
  assert.throws(() => settings.validate({ retentionMs: 1.5 }), /non-negative integer/);
  assert.throws(() => settings.validate({ retentionMs: "1d" }), /non-negative integer/);
});

test("root falls back to defaultRoot until a valid configured root is stored", (t) => {
  const { store, settings } = settingsFor(t, "/default/workspaces");

  assert.equal(settings.root(), "/default/workspaces");

  const first = path.join(path.dirname(store.dbPath), "first");
  store.capability.set("workspace", { config: { root: first } });
  assert.equal(settings.root(), path.resolve(first));
  assert.equal(settings.pathFor("TASK-1"), path.join(path.resolve(first), "TASK-1"));

  store.db.prepare("UPDATE capabilities SET config_json=? WHERE name='workspace'").run(JSON.stringify({ root: "/tmp/a/../b" }));
  assert.equal(settings.root(), path.resolve("/tmp/a/../b"));

  store.db.prepare("UPDATE capabilities SET config_json=? WHERE name='workspace'").run(JSON.stringify({ root: 5 }));
  assert.equal(settings.root(), "/default/workspaces", "a non-string stored root is ignored");

  store.db.prepare("UPDATE capabilities SET config_json=? WHERE name='workspace'").run(JSON.stringify({ root: "  " }));
  assert.equal(settings.root(), "/default/workspaces", "a blank stored root is ignored");

  store.db.prepare("UPDATE capabilities SET config_json=? WHERE name='workspace'").run("not json");
  assert.equal(settings.root(), "/default/workspaces", "malformed config_json falls back");
});

test("retentionMs reads a positive integer and reports zero otherwise", (t) => {
  const { store, settings } = settingsFor(t);

  assert.equal(settings.retentionMs(), 0);

  store.capability.set("workspace", { config: { retentionMs: 0 } });
  assert.equal(settings.retentionMs(), 0);

  store.capability.set("workspace", { config: { retentionMs: 60000 } });
  assert.equal(settings.retentionMs(), 60000);

  store.db.prepare("UPDATE capabilities SET config_json=? WHERE name='workspace'").run(JSON.stringify({ retentionMs: -1 }));
  assert.equal(settings.retentionMs(), 0);

  store.db.prepare("UPDATE capabilities SET config_json=? WHERE name='workspace'").run(JSON.stringify({ retentionMs: 1.5 }));
  assert.equal(settings.retentionMs(), 0);

  store.db.prepare("UPDATE capabilities SET config_json=? WHERE name='workspace'").run("not json");
  assert.equal(settings.retentionMs(), 0);
});

test("pathFor derives from the root read on each call", (t) => {
  const { store, settings } = settingsFor(t, "/srv/default");
  const second = path.join(path.dirname(store.dbPath), "second");

  assert.equal(settings.pathFor("TASK-9"), path.join("/srv/default", "TASK-9"));

  store.capability.set("workspace", { config: { root: second } });
  assert.equal(settings.pathFor("TASK-9"), path.join(path.resolve(second), "TASK-9"));
  assert.equal(settings.pathFor("bad/id"), path.join(path.resolve(second), "bad_id"));
});
