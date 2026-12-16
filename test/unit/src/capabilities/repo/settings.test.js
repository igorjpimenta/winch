import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { createRepoSettings } from "../../../../../src/capabilities/repo/settings.js";
import { jsonIn } from "../../../../../src/store/core.js";
import { makeStore } from "../../store/_helpers.js";

function makeSettings(t, defaultRepoRoot = "/tmp/winch-default-repos") {
  const store = makeStore(t);
  const settings = createRepoSettings({ db: store.db, jsonIn, defaultRepoRoot });
  return { store, settings, db: store.db };
}

test("enabled defaults to true without a row and reads the stored toggle", (t) => {
  const { store, settings } = makeSettings(t);

  assert.equal(settings.enabled("repo"), true);
  assert.equal(settings.enabled("unknown"), true);

  store.capability.set("repo", { enabled: false });
  assert.equal(settings.enabled("repo"), false);

  store.capability.set("repo", { enabled: true });
  assert.equal(settings.enabled("repo"), true);
});

test("config falls back to an empty object for missing or malformed JSON", (t) => {
  const { store, settings, db } = makeSettings(t);

  assert.deepEqual(settings.config(), {});
  store.capability.set("repo", { config: { repoRoot: "/tmp/winch-configured" } });
  assert.deepEqual(settings.config(), { repoRoot: "/tmp/winch-configured" });

  db.prepare("UPDATE capabilities SET config_json=? WHERE name='repo'").run("not-json");
  assert.deepEqual(settings.config(), {});
  db.prepare("UPDATE capabilities SET config_json=? WHERE name='repo'").run("null");
  assert.deepEqual(settings.config(), {});
});

test("repoRoot uses the default unless a non-empty string is configured", (t) => {
  const { store, settings, db } = makeSettings(t, "/tmp/winch-default-repos");

  assert.equal(settings.repoRoot(), "/tmp/winch-default-repos");
  store.capability.set("repo", { config: { repoRoot: "/tmp/winch-a/../winch-b" } });
  assert.equal(settings.repoRoot(), "/tmp/winch-b");
  assert.equal(settings.repoRoot(), path.resolve("/tmp/winch-a/../winch-b"));

  db.prepare("UPDATE capabilities SET config_json=? WHERE name='repo'").run(JSON.stringify({ repoRoot: "   " }));
  assert.equal(settings.repoRoot(), "/tmp/winch-default-repos");
  db.prepare("UPDATE capabilities SET config_json=? WHERE name='repo'").run(JSON.stringify({ repoRoot: 42 }));
  assert.equal(settings.repoRoot(), "/tmp/winch-default-repos");
});

test("gitDirFor places a slugged .git directory under the configured root", (t) => {
  const { store, settings } = makeSettings(t, "/tmp/winch-repos");

  assert.equal(settings.gitDirFor("github.com/Acme/Site"), path.join("/tmp/winch-repos", "github.com__Acme__Site.git"));

  store.capability.set("repo", { config: { repoRoot: "/tmp/winch-other" } });
  assert.equal(settings.gitDirFor("/tmp/winch/source"), path.join("/tmp/winch-other", "tmp__winch__source.git"));
});

test("validate accepts only an object with an absolute repoRoot", (t) => {
  const { settings } = makeSettings(t);

  assert.doesNotThrow(() => settings.validate({}));
  assert.doesNotThrow(() => settings.validate({ repoRoot: "/tmp/winch-root" }));

  assert.throws(() => settings.validate(null), /config must be an object/);
  assert.throws(() => settings.validate([]), /config must be an object/);
  assert.throws(() => settings.validate("x"), /config must be an object/);
  assert.throws(() => settings.validate({ other: "/tmp/x" }), /unknown config key/);
  assert.throws(() => settings.validate({ repoRoot: "" }), /non-empty string/);
  assert.throws(() => settings.validate({ repoRoot: "   " }), /non-empty string/);
  assert.throws(() => settings.validate({ repoRoot: 5 }), /non-empty string/);
  assert.throws(() => settings.validate({ repoRoot: "relative/repos" }), /must be absolute/);
});
