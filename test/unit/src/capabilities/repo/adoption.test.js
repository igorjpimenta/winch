import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { createAdoption } from "../../../../../src/capabilities/repo/adoption.js";
import { canonicalRemote } from "../../../../../src/capabilities/repo/remote.js";
import { makeStore, seedHierarchy } from "../../store/_helpers.js";

const PINNED_ENV = {
  GIT_AUTHOR_NAME: "winch-test",
  GIT_AUTHOR_EMAIL: "winch@test.invalid",
  GIT_COMMITTER_NAME: "winch-test",
  GIT_COMMITTER_EMAIL: "winch@test.invalid",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
};
const savedEnv = {};
for (const [key, value] of Object.entries(PINNED_ENV)) {
  savedEnv[key] = process.env[key];
  process.env[key] = value;
}
after(() => {
  for (const key of Object.keys(PINNED_ENV)) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});
const GIT_ENV = { ...process.env, ...PINNED_ENV };

function git(args) {
  return execFileSync("git", args, { encoding: "utf8", env: GIT_ENV, stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function makeOrigin(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-adopt-origin-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const work = path.join(dir, "work");
  mkdirSync(work, { recursive: true });
  git(["init", "-q", "-b", "main", work]);
  writeFileSync(path.join(work, "README.md"), "hello\n");
  git(["-C", work, "add", "."]);
  git(["-C", work, "commit", "-qm", "init"]);
  const bare = path.join(dir, "origin.git");
  git(["clone", "-q", "--bare", work, bare]);
  git(["-C", bare, "remote", "remove", "origin"]);
  return bare;
}

function realAdoption(store) {
  const getRepo = (id) => store.db.prepare("SELECT * FROM repos WHERE id=?").get(id) ?? null;
  return { getRepo, adoption: createAdoption({ db: store.db, appendEvent: store.event.append, getRepo }) };
}

function insertRepo(db, { id, url, gitDir, state = "ready" }) {
  db.prepare(`
    INSERT INTO repos(id, url, git_dir, state, error, last_fetch_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, NULL, 500, 100, 500)
  `).run(id, url, gitDir, state);
}

function insertCheckout(db, { id, workspaceId, repoId, taskId }) {
  db.prepare(`
    INSERT INTO repo_checkouts(id, workspace_id, repo_id, path, branch, base, state, error, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 'main', 'ready', NULL, 100, 500)
  `).run(id, workspaceId, repoId, path.join("/tmp", `winch-adopt-tree-${taskId}`), `winch/${taskId}`);
}

function makeAmbiguousOrigin(t) {
  const ambiguous = makeOrigin(t);
  git(["-C", ambiguous, "remote", "add", "origin", makeOrigin(t)]);
  git(["-C", ambiguous, "remote", "add", "upstream", makeOrigin(t)]);
  return ambiguous;
}

function makeExistsScenario(store, getRepo, t) {
  const target = makeOrigin(t);
  const exists = makeOrigin(t);
  git(["-C", exists, "remote", "add", "origin", target]);
  const custom = createAdoption({
    db: store.db,
    appendEvent: store.event.append,
    getRepo: (id) => (id === canonicalRemote(target) ? { id } : getRepo(id)),
  });
  return { custom, exists, target };
}

function makeCredentialSource(t, store) {
  const credentialSource = makeOrigin(t);
  git(["-C", credentialSource, "remote", "add", "origin", "https://git:secret@github.com/Acme/Site.git"]);
  insertRepo(store.db, {
    id: credentialSource,
    url: credentialSource,
    gitDir: path.join(path.dirname(credentialSource), "credential.git"),
  });
  return credentialSource;
}

function makeAdoptFixture(t, store) {
  const { story, task } = seedHierarchy(store);
  const second = store.task.create({ storyId: story.id, title: "second", status: "ready", assigned: "agent-b", assigneeHarness: "system" });
  const ws1 = store.workspace.ensure(task.id);
  const ws2 = store.workspace.ensure(second.id);
  const source = makeOrigin(t);
  const target = makeOrigin(t);
  git(["-C", source, "remote", "add", "origin", target]);
  const cloneDir = path.join(path.dirname(source), "clone-for-adopt.git");
  git(["clone", "-q", "--bare", source, cloneDir]);
  const head = git(["--git-dir", cloneDir, "rev-parse", "HEAD"]);
  git(["--git-dir", cloneDir, "update-ref", "refs/heads/winch/keep", head]);

  insertRepo(store.db, { id: source, url: source, gitDir: cloneDir });
  insertCheckout(store.db, { id: "CHK-adopt-1", workspaceId: ws1.id, repoId: source, taskId: task.id });
  insertCheckout(store.db, { id: "CHK-adopt-2", workspaceId: ws2.id, repoId: source, taskId: second.id });
  return { task, second, source, target, cloneDir, head };
}

function assertAdoptedEvent(event, source, target) {
  assert.equal(event.actor, "system");
  assert.equal(event.note, `${source} -> ${target}`);
  assert.equal(event.from_status, "ready");
  assert.equal(event.to_status, "ready");
  assert.equal(event.created_at, 7777);
}

test("sourceOrigin refuses non-path remotes and unreadable sources", (t) => {
  const store = makeStore(t);
  const { adoption } = realAdoption(store);
  const dir = mkdtempSync(path.join(tmpdir(), "winch-adopt-missing-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  assert.deepEqual(
    adoption.sourceOrigin({ id: "github.com/Acme/Site", url: "https://github.com/Acme/Site.git" }),
    { ok: false, reason: "not-a-path" },
  );
  assert.deepEqual(
    adoption.sourceOrigin({ id: path.join(dir, "missing"), url: path.join(dir, "missing") }),
    { ok: false, reason: "unreadable" },
  );
  assert.deepEqual(
    adoption.sourceOrigin({ id: dir, url: dir }),
    { ok: false, reason: "unreadable" },
  );
});

test("sourceOrigin reports no-origin, ambiguous, same and invalid origins", (t) => {
  const store = makeStore(t);
  const { adoption, getRepo } = realAdoption(store);

  const plain = makeOrigin(t);
  assert.deepEqual(adoption.sourceOrigin({ id: plain, url: plain }), { ok: false, reason: "no-origin" });

  const ambiguous = makeAmbiguousOrigin(t);
  const ambiguousResult = adoption.sourceOrigin({ id: ambiguous, url: ambiguous });
  assert.equal(ambiguousResult.ok, false);
  assert.equal(ambiguousResult.reason, "ambiguous");
  assert.deepEqual([...ambiguousResult.remotes].sort(), ["origin", "upstream"]);

  const self = makeOrigin(t);
  git(["-C", self, "remote", "add", "origin", self]);
  assert.deepEqual(adoption.sourceOrigin({ id: self, url: self }), { ok: false, reason: "same" });

  const invalid = makeOrigin(t);
  git(["-C", invalid, "remote", "add", "origin", "acme/site"]);
  assert.deepEqual(adoption.sourceOrigin({ id: invalid, url: invalid }), { ok: false, reason: "invalid" });

  const { custom, exists, target } = makeExistsScenario(store, getRepo, t);
  assert.deepEqual(custom.sourceOrigin({ id: exists, url: exists }), {
    ok: false,
    reason: "exists",
    key: canonicalRemote(target),
  });
});

test("sourceOrigin returns the canonical key and raw origin URL for a single-origin source", (t) => {
  const store = makeStore(t);
  const { adoption } = realAdoption(store);
  const source = makeOrigin(t);
  const target = makeOrigin(t);
  git(["-C", source, "remote", "add", "origin", target]);

  assert.deepEqual(adoption.sourceOrigin({ id: source, url: source }), {
    ok: true,
    key: canonicalRemote(target),
    url: target,
  });

  const remoteSource = makeOrigin(t);
  git(["-C", remoteSource, "remote", "add", "origin", "https://git:secret@github.com/Acme/Site.git"]);
  assert.deepEqual(adoption.sourceOrigin({ id: remoteSource, url: remoteSource }), {
    ok: true,
    key: "github.com/Acme/Site",
    url: "https://git:secret@github.com/Acme/Site.git",
  });
});

test("adoptable handles missing, refused and credential-bearing sources", (t) => {
  const store = makeStore(t);
  const { adoption, getRepo } = realAdoption(store);

  assert.deepEqual(adoption.adoptable("/tmp/winch-adopt-missing"), { adoptable: false, reason: "missing" });

  const plain = makeOrigin(t);
  insertRepo(store.db, { id: plain, url: plain, gitDir: path.join(path.dirname(plain), "plain.git") });
  assert.deepEqual(adoption.adoptable(plain), { adoptable: false, reason: "no-origin", remotes: undefined });

  const ambiguous = makeAmbiguousOrigin(t);
  insertRepo(store.db, { id: ambiguous, url: ambiguous, gitDir: path.join(path.dirname(ambiguous), "ambiguous.git") });
  const ambiguousResult = adoption.adoptable(ambiguous);
  assert.equal(ambiguousResult.adoptable, false);
  assert.equal(ambiguousResult.reason, "ambiguous");
  assert.deepEqual([...ambiguousResult.remotes].sort(), ["origin", "upstream"]);

  const credentialSource = makeCredentialSource(t, store);
  assert.deepEqual(adoption.adoptable(credentialSource), {
    adoptable: true,
    from: credentialSource,
    to: "github.com/Acme/Site",
    url: "https://github.com/Acme/Site.git",
  });
  assert.equal(getRepo("github.com/Acme/Site"), null);
});

test("adopt rewrites the clone origin, keeps refs, cascades the repo id and logs each item", (t) => {
  const store = makeStore(t);
  const { adoption } = realAdoption(store);
  const { task, second, source, target, cloneDir, head } = makeAdoptFixture(t, store);
  const result = adoption.adopt(source, 7777);
  assert.deepEqual(result, {
    adopted: true,
    from: source,
    to: target,
    url: target,
    items: 2,
  });
  assert.equal(store.repo.getRepo(source), null);
  const repo = store.repo.getRepo(target);
  assert.equal(repo.url, target);
  assert.equal(repo.git_dir, cloneDir);
  assert.equal(repo.state, "ready");
  assert.equal(repo.updated_at, 7777);
  assert.equal(repo.created_at, 100);
  assert.equal(git(["--git-dir", cloneDir, "remote", "get-url", "origin"]), target);
  assert.equal(git(["--git-dir", cloneDir, "rev-parse", "refs/heads/winch/keep"]), head);
  const checks = store.db.prepare("SELECT id, repo_id FROM repo_checkouts ORDER BY id").all();
  assert.deepEqual(checks.map((row) => row.repo_id), [target, target]);
  const events = store.db.prepare("SELECT * FROM item_events WHERE kind='repo.adopted' ORDER BY item_id").all();
  assert.equal(events.length, 2);
  assert.deepEqual(events.map((event) => event.item_id).sort(), [task.id, second.id].sort());
  for (const event of events) assertAdoptedEvent(event, source, target);
});

test("adopt refuses missing repos and sources without a usable origin", (t) => {
  const store = makeStore(t);
  const { adoption } = realAdoption(store);

  assert.deepEqual(adoption.adopt("/tmp/winch-adopt-missing", 100), { adopted: false, reason: "missing" });

  const plain = makeOrigin(t);
  insertRepo(store.db, { id: plain, url: plain, gitDir: path.join(path.dirname(plain), "plain.git") });
  assert.deepEqual(adoption.adopt(plain, 100), { adopted: false, reason: "no-origin" });
  assert.equal(store.repo.getRepo(plain).id, plain);
  assert.deepEqual(store.db.prepare("SELECT * FROM item_events WHERE kind='repo.adopted'").all(), []);
});

test("adopt reports a clone failure without rewriting the repo row", (t) => {
  const store = makeStore(t);
  const { adoption } = realAdoption(store);
  const source = makeOrigin(t);
  const target = makeOrigin(t);
  git(["-C", source, "remote", "add", "origin", target]);
  const badDir = path.join(path.dirname(source), "not-a-repo");
  mkdirSync(badDir, { recursive: true });
  writeFileSync(path.join(badDir, "file.txt"), "x\n");
  insertRepo(store.db, { id: source, url: source, gitDir: badDir });

  const result = adoption.adopt(source, 7777);
  assert.equal(result.adopted, false);
  assert.equal(result.reason, "clone");
  assert.equal(typeof result.error, "string");
  assert.ok(result.error.length > 0);
  assert.equal(store.repo.getRepo(source).id, source);
  assert.equal(store.repo.getRepo(source).updated_at, 500);
  assert.equal(store.repo.getRepo(target), null);
  assert.deepEqual(store.db.prepare("SELECT * FROM item_events WHERE kind='repo.adopted'").all(), []);
});
