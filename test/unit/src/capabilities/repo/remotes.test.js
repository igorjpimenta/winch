import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createRepoRemotes } from "../../../../../src/capabilities/repo/remotes.js";
import { createRepoSettings } from "../../../../../src/capabilities/repo/settings.js";
import { jsonIn } from "../../../../../src/store/core.js";
import { makeStore, seedHierarchy } from "../../store/_helpers.js";

function makeRemotes(t, adoptable = () => ({ adoptable: false })) {
  const store = makeStore(t);
  const defaultRepoRoot = path.join(path.dirname(store.dbPath), "repos");
  const settings = createRepoSettings({ db: store.db, jsonIn, defaultRepoRoot });
  const getRepo = (id) => store.db.prepare("SELECT * FROM repos WHERE id=?").get(id) ?? null;
  const remotes = createRepoRemotes({ db: store.db, now: () => 5000, settings, getRepo, adoptable });
  return { store, db: store.db, settings, getRepo, remotes };
}

function makeRemoteListScenario(t) {
  const a = "/tmp/winch/remotes-a";
  const aKey = path.resolve(a);
  const b = "/tmp/winch/remotes-b";
  const { store, remotes, settings } = makeRemotes(t, (id) =>
    id === aKey ? { adoptable: true, to: "github.com/Acme/Site" } : { adoptable: false, reason: "no-origin" });
  const { task } = seedHierarchy(store);

  remotes.remoteAdd({ remote: a, at: 100 });
  remotes.remoteAdd({ remote: "https://git:secret@github.com/Acme/Site.git", at: 200 });
  const gitDir = settings.gitDirFor(aKey);
  mkdirSync(gitDir, { recursive: true });
  writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n");
  store.repo.bind({ itemId: task.id, remote: a });
  return { remotes, aKey };
}

test("resolveRemote accepts a known key or a new URL", (t) => {
  const { remotes } = makeRemotes(t);

  // A local path canonicalizes to the resolved path, so the expected key is
  // platform-native: on Windows `/tmp/x` resolves against the cwd drive.
  const localKey = path.resolve("/tmp/winch/remotes-a");
  assert.deepEqual(remotes.resolveRemote("  /tmp/winch/remotes-a  "), {
    url: "/tmp/winch/remotes-a",
    key: localKey,
  });
  assert.deepEqual(remotes.resolveRemote("https://github.com/Acme/Site.git"), {
    url: "https://github.com/Acme/Site.git",
    key: "github.com/Acme/Site",
  });

  const added = remotes.remoteAdd({ remote: "/tmp/winch/remotes-a" });
  assert.equal(added.id, localKey);
  // Resolving a known key returns the row's stored URL (the pasted text),
  // which on Windows need not equal the resolved key.
  assert.deepEqual(remotes.resolveRemote(added.id), { url: "/tmp/winch/remotes-a", key: localKey });
  assert.throws(() => remotes.resolveRemote(""), /remote is required/);
  assert.throws(() => remotes.resolveRemote(undefined), /remote is required/);
  assert.throws(() => remotes.resolveRemote("--evil"), /invalid remote/);
});

test("remoteAdd records a bound repo row with a redacted reply and default git dir", (t) => {
  const { remotes, getRepo, store, settings } = makeRemotes(t);

  const row = remotes.remoteAdd({
    remote: "https://git:ghp_secret@github.com/Acme/Site.git",
    at: 1234,
  });

  assert.equal(row.id, "github.com/Acme/Site");
  assert.equal(row.url, "https://github.com/Acme/Site.git");
  assert.equal(row.state, "bound");
  assert.equal(row.exists, false);
  assert.equal(row.git_dir, settings.gitDirFor("github.com/Acme/Site"));
  assert.equal(row.git_dir, path.join(path.dirname(store.dbPath), "repos", "github.com__Acme__Site.git"));
  assert.equal(row.created_at, 1234);
  assert.equal(row.updated_at, 1234);

  const stored = getRepo("github.com/Acme/Site");
  assert.equal(stored.url, "https://git:ghp_secret@github.com/Acme/Site.git");
  assert.equal(stored.error, null);
  assert.equal(stored.last_fetch_at, null);
});

test("remoteAdd updates the URL on the same identity without changing createdAt", (t) => {
  const { remotes, getRepo } = makeRemotes(t);

  const first = remotes.remoteAdd({ remote: "https://github.com/Acme/Site.git", at: 100 });
  assert.equal(first.created_at, 100);

  const moved = remotes.remoteAdd({ remote: "git@github.com:Acme/Site.git", at: 200 });
  assert.equal(moved.id, first.id);
  assert.equal(moved.url, "git@github.com:Acme/Site.git");
  assert.equal(moved.updated_at, 200);
  assert.equal(moved.created_at, 100);
  assert.equal(getRepo(first.id).url, "git@github.com:Acme/Site.git");

  const unchanged = remotes.remoteAdd({ remote: "git@github.com:Acme/Site.git", at: 300 });
  assert.equal(unchanged.updated_at, 200);
  assert.equal(unchanged.created_at, 100);
});

test("remoteAdd reports whether the clone already has a HEAD marker", (t) => {
  const { remotes, settings } = makeRemotes(t);

  const bound = remotes.remoteAdd({ remote: "/tmp/winch/remotes-head" });
  assert.equal(bound.exists, false);

  const gitDir = settings.gitDirFor(bound.id);
  mkdirSync(gitDir, { recursive: true });
  writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n");

  const again = remotes.remoteAdd({ remote: "/tmp/winch/remotes-head" });
  assert.equal(again.exists, true);
});

test("remoteList reports disk truth, checkout counts, unpushed refs and adoptability", (t) => {
  const { remotes, aKey } = makeRemoteListScenario(t);

  const listed = remotes.remoteList();
  assert.deepEqual(listed.map((row) => row.id), [aKey, "github.com/Acme/Site"]);
  const [first, second] = listed;
  assert.equal(first.id, aKey);
  assert.equal(first.exists, true);
  assert.equal(first.state, "bound");
  assert.equal(first.since, 100);
  assert.equal(first.last_fetch_at, null);
  assert.equal(first.checkouts, 1);
  assert.deepEqual(first.unpushed, []);
  assert.equal(first.adoptable, true);

  assert.equal(second.url, "https://github.com/Acme/Site.git");
  assert.equal(second.exists, false);
  assert.equal(second.checkouts, 0);
  assert.equal(second.adoptable, false);
});
