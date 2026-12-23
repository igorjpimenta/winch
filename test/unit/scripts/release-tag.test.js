// release-tag.test.js — release-tag.mjs: tag admission, publish channel and registry tombstone gate.
import test from "node:test";
import assert from "node:assert/strict";

import { checkRegistryGate, validateReleaseTag } from "../../../scripts/release-tag.mjs";

test("core stable and beta tags resolve their publish channel", () => {
  const stable = validateReleaseTag({
    refName: "2026.12.21",
    packageVersion: "2026.12.21",
    today: "2026-12-21",
  });
  assert.deepEqual(stable, { ok: true, tag: "2026.12.21", channel: "latest" });

  const beta = validateReleaseTag({
    refName: "2026.12.21-beta.2",
    packageVersion: "2026.12.21-beta.2",
    today: "2026-12-21",
  });
  assert.deepEqual(beta, { ok: true, tag: "2026.12.21-beta.2", channel: "beta" });
});

test("plugin tags strip their release prefix and reject another line's tag", () => {
  const ok = validateReleaseTag({
    refName: "winch-github-2026.12.21-beta.1",
    prefix: "winch-github-",
    packageVersion: "2026.12.21-beta.1",
    today: "2026-12-21",
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.tag, "2026.12.21-beta.1");
  assert.equal(ok.channel, "beta");

  const wrong = validateReleaseTag({
    refName: "winch-opencode-2026.12.21-beta.1",
    prefix: "winch-github-",
    packageVersion: "2026.12.21-beta.1",
    today: "2026-12-21",
  });
  assert.equal(wrong.ok, false);
  assert.match(wrong.error, /not release pattern winch-github-<semver>/);
});

test("tag admission rejects malformed, mismatched, zero-padded and stale-date tags", () => {
  const malformed = validateReleaseTag({
    refName: "v2026.12.21",
    packageVersion: "v2026.12.21",
    today: "2026-12-21",
  });
  assert.equal(malformed.ok, false);
  assert.match(malformed.error, /not release pattern/);

  const mismatched = validateReleaseTag({
    refName: "2026.12.21-beta.1",
    packageVersion: "2026.12.21-beta.2",
    today: "2026-12-21",
  });
  assert.equal(mismatched.ok, false);
  assert.match(mismatched.error, /!= package\.json/);

  const padded = validateReleaseTag({
    refName: "2026.12.03",
    packageVersion: "2026.12.03",
    today: "2026-12-03",
  });
  assert.equal(padded.ok, false);
  assert.match(padded.error, /zero-padded/);

  const stale = validateReleaseTag({
    refName: "2026.12.20-beta.1",
    packageVersion: "2026.12.20-beta.1",
    today: "2026-12-21",
  });
  assert.equal(stale.ok, false);
  assert.match(stale.error, /tag date 2026-12-20 != UTC date 2026-12-21/);

  const betaZero = validateReleaseTag({
    refName: "2026.12.21-beta.0",
    packageVersion: "2026.12.21-beta.0",
    today: "2026-12-21",
  });
  assert.equal(betaZero.ok, false);
  assert.match(betaZero.error, /beta\.0 — same-day rebuilds start at beta\.1/);
});

test("registry gate publishes an unseen version", () => {
  const calls = [];
  const result = checkRegistryGate({
    packageName: "@igorjpimenta/winch",
    version: "2026.12.21-beta.1",
    runNpm: (args) => {
      calls.push(args);
      return { status: 1, stdout: "", stderr: "E404" };
    },
  });
  assert.equal(result.skip, false);
  assert.match(result.message, /unused on the registry/);
  assert.deepEqual(calls, [["view", "@igorjpimenta/winch", "time", "--json"]]);
});

test("registry gate skips a live version and refuses an unpublished tombstone", () => {
  const times = { time: { "2026.12.20-beta.1": "2026-12-20T00:00:00Z" } };
  const live = checkRegistryGate({
    packageName: "@igorjpimenta/winch",
    version: "2026.12.20-beta.1",
    runNpm: (args) => {
      if (args[2] === "time") return { status: 0, stdout: JSON.stringify(times), stderr: "" };
      return { status: 0, stdout: "2026.12.20-beta.1", stderr: "" };
    },
  });
  assert.equal(live.skip, true);
  assert.match(live.notice, /already published; skipping/);

  const tomb = checkRegistryGate({
    packageName: "@igorjpimenta/winch",
    version: "2026.12.20-beta.1",
    runNpm: (args) => {
      if (args[2] === "time") return { status: 0, stdout: JSON.stringify(times), stderr: "" };
      return { status: 1, stdout: "", stderr: "E404" };
    },
  });
  assert.equal(tomb.skip, null);
  assert.match(tomb.error, /published before and unpublished/);
});
