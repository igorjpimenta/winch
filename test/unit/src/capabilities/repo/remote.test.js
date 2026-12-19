import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {
  DEFAULT_BASE,
  normalizeRemote,
  normalizeBase,
  normalizeBranch,
  canonicalRemote,
  redactRemote,
  repoSlug,
  worktreePathFor,
} from "../../../../../src/capabilities/repo/remote.js";

test("normalizeRemote trims and rejects empty, option-like and unsafe values", () => {
  assert.equal(normalizeRemote("  https://example.com/acme/site.git  "), "https://example.com/acme/site.git");
  assert.equal(normalizeRemote("git@github.com:acme/site.git"), "git@github.com:acme/site.git");
  assert.equal(normalizeRemote("/tmp/winch/repo"), "/tmp/winch/repo");
  assert.throws(() => normalizeRemote(undefined), /remote is required/);
  assert.throws(() => normalizeRemote("   "), /remote is required/);
  assert.throws(() => normalizeRemote("-upload-pack=evil"), /invalid remote/);
  assert.throws(() => normalizeRemote("https://example.com/a b"), /invalid remote/);
  assert.throws(() => normalizeRemote("https://example.com/a;rm"), /invalid remote/);
});

test("normalizeBase defaults to main and rejects option-like or traversal names", () => {
  assert.equal(DEFAULT_BASE, "main");
  assert.equal(normalizeBase(undefined), "main");
  assert.equal(normalizeBase(null), "main");
  assert.equal(normalizeBase(""), "main");
  assert.equal(normalizeBase("  release/1  "), "release/1");
  assert.throws(() => normalizeBase("-f"), /invalid base branch/);
  assert.throws(() => normalizeBase("a..b"), /invalid base branch/);
  assert.throws(() => normalizeBase("bad branch"), /invalid base branch/);
  assert.throws(() => normalizeBase("   "), /invalid base branch/);
});

test("normalizeBranch requires a safe non-empty branch without traversal or trailing slash", () => {
  assert.equal(normalizeBranch("  winch/task-1  "), "winch/task-1");
  assert.throws(() => normalizeBranch(undefined), /invalid branch/);
  assert.throws(() => normalizeBranch(""), /invalid branch/);
  assert.throws(() => normalizeBranch("-main"), /invalid branch/);
  assert.throws(() => normalizeBranch("a..b"), /invalid branch/);
  assert.throws(() => normalizeBranch("winch/task/"), /invalid branch/);
  assert.throws(() => normalizeBranch("bad branch"), /invalid branch/);
});

test("canonicalRemote folds transport, host case, credentials and .git suffix", () => {
  assert.equal(canonicalRemote("https://github.com/Acme/Site.git"), "github.com/Acme/Site");
  assert.equal(canonicalRemote("https://git:secret@GitHub.com/Acme/Site.git/"), "github.com/Acme/Site");
  assert.equal(canonicalRemote("git@github.com:Acme/Site.git"), "github.com/Acme/Site");
  assert.equal(canonicalRemote("ssh://git@github.com/Acme/Site"), "github.com/Acme/Site");
  assert.equal(canonicalRemote("ssh://git@host:2222/x"), "host:2222/x");
  assert.equal(canonicalRemote("git@host:2222/x"), "host/2222/x");
  // A local path canonicalizes to the resolved path, so the expected key is
  // platform-native: on Windows `/tmp/x` resolves against the cwd drive.
  const local = canonicalRemote("/tmp/winch/x");
  assert.equal(local, path.resolve("/tmp/winch/x"));
  assert.equal(canonicalRemote("/tmp/winch/x.git"), path.resolve("/tmp/winch/x.git"));
  assert.equal(canonicalRemote("/tmp/winch/x/"), path.resolve("/tmp/winch/x"));
  assert.throws(() => canonicalRemote("acme/site"), /must be a URL/);
  assert.throws(() => canonicalRemote("--upload-pack=evil"), /invalid remote/);
  assert.throws(() => canonicalRemote("https://github.com/.git"), /has no path/);
  assert.throws(() => canonicalRemote("https://github.com"), /must be a URL/);
});

test("canonicalRemote resolves file URLs to local paths and refuses non-absolute ones", () => {
  const dir = path.resolve("/tmp/winch-file-url");
  assert.equal(canonicalRemote(`file://${dir}/`), dir);
  assert.equal(canonicalRemote(`file://${dir}/repo.git`), path.join(dir, "repo.git"));
  assert.throws(() => canonicalRemote(`file://${dir}/a%20b`), /invalid remote/);
  assert.throws(() => canonicalRemote("file://relative/path"), /absolute path/);
});

test("redactRemote strips URL userinfo and leaves non-URL forms alone", () => {
  assert.equal(redactRemote("https://user:pass@example.com/a.git"), "https://example.com/a.git");
  assert.equal(redactRemote("ssh://git@example.com/a.git"), "ssh://example.com/a.git");
  assert.equal(redactRemote("https://example.com/a.git"), "https://example.com/a.git");
  assert.equal(redactRemote("git@example.com:a.git"), "git@example.com:a.git");
  assert.equal(redactRemote(null), "");
  assert.equal(redactRemote(undefined), "");
});

test("repoSlug folds unsafe runs and trims edge underscores", () => {
  assert.equal(repoSlug("github.com/Acme/Site"), "github.com__Acme__Site");
  assert.equal(repoSlug("host:2222/x"), "host__2222__x");
  assert.equal(repoSlug("/tmp/winch/x"), "tmp__winch__x");
  assert.equal(repoSlug("a---b"), "a---b");
  assert.equal(repoSlug("///"), "repo");
  assert.equal(repoSlug(""), "repo");
});

test("worktreePathFor nests the slug under the workspace repos directory", () => {
  assert.equal(worktreePathFor("/ws", "github.com/Acme/Site"), path.join("/ws", "repos", "github.com__Acme__Site"));
});
