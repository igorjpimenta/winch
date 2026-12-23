import { test } from "node:test";
import assert from "node:assert/strict";
import { parseArgs, normalizeBaseUrl, usageText, DEFAULT_URL, DEFAULT_AGENT } from "../../../../../../../../plugins/server/tui/winch/src/core/args.ts";

test("parseArgs defaults, url normalization, env token/agent/session and flags", () => {
  assert.deepEqual(parseArgs([], {}), { url: DEFAULT_URL, token: "", agent: DEFAULT_AGENT, help: false, version: false, session: null });
  const parsed = parseArgs(["--url", "http://127.0.0.1:4000/", "--help"], { WINCH_BEARER: "tok", WINCH_OPERATOR_AGENT: " alice ", WINCH_OPERATOR_SESSION: "ses_x" });
  assert.equal(parsed.url, "http://127.0.0.1:4000");
  assert.equal(parsed.token, "tok");
  assert.equal(parsed.agent, "alice");
  assert.equal(parsed.session, "ses_x");
  assert.equal(parsed.help, true);
  assert.equal(parseArgs(["--url=http://localhost:3"], {}).url, "http://localhost:3");
  assert.equal(parseArgs(["-v"], {}).version, true);
  assert.equal(parseArgs(["--version"], {}).version, true);
});

test("parseArgs rejects tokens on argv, unknown flags, empty values and bad URLs", () => {
  assert.throws(() => parseArgs(["--token", "secret"], {}), /WINCH_BEARER/);
  assert.throws(() => parseArgs(["--token=secret"], {}), /WINCH_BEARER/);
  assert.throws(() => parseArgs(["--bogus"], {}), /unknown option/);
  assert.throws(() => parseArgs(["positional"], {}), /unexpected argument/);
  assert.throws(() => parseArgs(["--url"], {}), /requires a value/);
  assert.throws(() => parseArgs(["--url="], {}), /must not be empty/);
  assert.throws(() => parseArgs(["--repo", "/srv/repo"], {}), /unknown option/);
  assert.throws(() => normalizeBaseUrl("ftp://x"), /http or https/);
  assert.throws(() => normalizeBaseUrl("http://x/path?q=1"), /query or fragment/);
  assert.throws(() => normalizeBaseUrl("http://user:pass@x"), /credentials/);
  assert.equal(normalizeBaseUrl("https://example.test/prefix/"), "https://example.test/prefix");
  assert.match(usageText(), /WINCH_BEARER/);
  assert.doesNotMatch(usageText(), /WINCH_OPERATOR_TOKEN/);
  assert.doesNotMatch(usageText(), /--repo/);
});
