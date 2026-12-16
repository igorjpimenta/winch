import { test } from "node:test";
import assert from "node:assert/strict";
import { parseArgs, normalizeBaseUrl, usageText, DEFAULT_URL, DEFAULT_AGENT } from "../src/args.ts";
import { createSessionId } from "../src/session.ts";
import { truncate, formatAge, formatDuration, formatCountdown, formatClock, formatTokens, formatCost, formatPair, formatList, statusGlyph, statusColor } from "../src/format.ts";
import { fuzzyMatch, fuzzyFilter } from "../src/fuzzy.ts";

test("parseArgs defaults, url normalization, repo prefill, env token/agent/session and flags", () => {
  assert.deepEqual(parseArgs([], {}), { url: DEFAULT_URL, repo: null, token: "", agent: DEFAULT_AGENT, help: false, version: false, session: null });
  const parsed = parseArgs(["--url", "http://127.0.0.1:4000/", "--repo", " /srv/repo ", "--help"], { WINCH_OPERATOR_TOKEN: "tok", WINCH_OPERATOR_AGENT: " alice ", WINCH_OPERATOR_SESSION: "ses_x" });
  assert.equal(parsed.url, "http://127.0.0.1:4000");
  assert.equal(parsed.repo, "/srv/repo");
  assert.equal(parsed.token, "tok");
  assert.equal(parsed.agent, "alice");
  assert.equal(parsed.session, "ses_x");
  assert.equal(parsed.help, true);
  assert.equal(parseArgs(["--url=http://localhost:3", "--repo=/a"], {}).url, "http://localhost:3");
  assert.equal(parseArgs(["--repo=/a"], {}).repo, "/a");
  assert.equal(parseArgs(["-v"], {}).version, true);
  assert.equal(parseArgs(["--version"], {}).version, true);
});

test("parseArgs rejects tokens on argv, unknown flags, empty values and bad URLs", () => {
  assert.throws(() => parseArgs(["--token", "secret"], {}), /WINCH_OPERATOR_TOKEN/);
  assert.throws(() => parseArgs(["--token=secret"], {}), /WINCH_OPERATOR_TOKEN/);
  assert.throws(() => parseArgs(["--bogus"], {}), /unknown option/);
  assert.throws(() => parseArgs(["positional"], {}), /unexpected argument/);
  assert.throws(() => parseArgs(["--url"], {}), /requires a value/);
  assert.throws(() => parseArgs(["--url="], {}), /must not be empty/);
  assert.throws(() => parseArgs(["--repo", "  "], {}), /must not be empty/);
  assert.throws(() => normalizeBaseUrl("ftp://x"), /http or https/);
  assert.throws(() => normalizeBaseUrl("http://x/path?q=1"), /query or fragment/);
  assert.throws(() => normalizeBaseUrl("http://user:pass@x"), /credentials/);
  assert.equal(normalizeBaseUrl("https://example.test/prefix/"), "https://example.test/prefix");
  assert.match(usageText(), /WINCH_OPERATOR_TOKEN/);
  assert.match(createSessionId(), /^ses_tui_[0-9a-f]{24}$/);
});

test("format helpers handle truncation, ages, durations, tokens, cost, pairs and status", () => {
  assert.equal(truncate("abcdef", 4), "abc…");
  assert.equal(truncate("abc", 5), "abc");
  assert.equal(truncate("abcdef", 1), "…");
  assert.equal(formatAge(1000, 31_000), "30s");
  assert.equal(formatAge(1000, 1000 + 5 * 60_000), "5m");
  assert.equal(formatAge(1000, 1000 + 2 * 3600_000), "2h");
  assert.equal(formatAge(1000, 1000 + 3 * 86400_000), "3d");
  assert.equal(formatAge(null), "—");
  assert.equal(formatDuration(65_000), "1m 05s");
  assert.equal(formatDuration(3_600_000 + 120_000), "1h 02m");
  assert.equal(formatCountdown(10_000, 5_000), "5s");
  assert.match(formatCountdown(10_000, 15_000), /expired/);
  assert.equal(formatClock(null), "—");
  assert.match(formatClock(1000), /^\d{2}:\d{2}:\d{2}$/);
  assert.equal(formatTokens(999), "999");
  assert.equal(formatTokens(1500), "1.5k");
  assert.equal(formatTokens(1_500_000), "1.5M");
  assert.equal(formatCost(1.234), "$1.23");
  assert.equal(formatCost(123.4), "$123.4");
  assert.equal(formatPair("codex", "builder"), "builder@codex");
  assert.equal(formatPair(null, null), "—");
  assert.equal(formatList(["a", "b", "c", "d"], 2), "a, b +2");
  assert.equal(statusGlyph("done"), "●");
  assert.equal(statusGlyph("blocked"), "▪");
  assert.match(statusColor("done"), /^#/);
});

test("fuzzyMatch scores exact/prefix/contiguous matches and rejects misses", () => {
  assert.equal(fuzzyMatch("", "anything").score, 0);
  assert.equal(fuzzyMatch("zzz", "abc"), null);
  const exact = fuzzyMatch("queues", "Queues");
  const prefix = fuzzyMatch("que", "Queues");
  const scattered = fuzzyMatch("qus", "Queues");
  assert.ok(exact.score > prefix.score);
  assert.ok(prefix.score > scattered.score);
  const filtered = fuzzyFilter("task", [{ title: "Task one" }, { title: "Other" }, { title: "a task" }], (x) => x.title);
  assert.equal(filtered.length, 2);
  assert.equal(filtered[0].item.title, "Task one");
});
