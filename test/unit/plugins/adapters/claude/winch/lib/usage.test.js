// usage.test.js — turn and headless usage mapping, resume-signal matching.
import test from "node:test";
import assert from "node:assert/strict";
import {
  isInvalidResumeSignal,
  parseHeadlessResult,
  remember,
  usageBody,
  usageFromHeadlessResult,
  usageFromTurnComplete,
} from "../../../../../../../plugins/adapters/claude/winch/lib/usage.js";

test("turn.complete maps finalized turn usage and keys by harness:agent:session", () => {
  const body = usageFromTurnComplete({
    turnId: "turn-1",
    usage: { model: "claude-sonnet", input_tokens: 10, output_tokens: 4, cache_read_input_tokens: 2 },
  }, { harness: "claude", agent: "atlas", session: "sess-1" });
  assert.deepEqual(body, {
    sessionKey: "claude:atlas:sess-1",
    turnRef: "turn-1",
    usage: { model: "claude-sonnet", tokensIn: 10, tokensOut: 4, cacheRead: 2, costUsd: null },
  });
  assert.equal(usageFromTurnComplete({ turnId: "t", usage: {} }, { harness: "claude", agent: "a", session: "s" }), null);
  assert.equal(usageFromTurnComplete({ turnId: "t" }, { harness: "claude", agent: "a", session: "s" }), null);
  assert.equal(usageBody({ harness: "claude", agent: "", session: "s", usage: body.usage }), null);
});

test("headless result parsing maps usage, model and costume delta", () => {
  const result = {
    type: "result",
    subtype: "success",
    uuid: "u-1",
    session_id: "sess-h",
    is_error: false,
    total_cost_usd: 1.25,
    usage: { input_tokens: 50, output_tokens: 20, cache_read_input_tokens: 3 },
    modelUsage: { "claude-opus": {} },
  };
  const body = usageFromHeadlessResult(result, { costUsd: 0.25, harness: "claude", agent: "atlas", session: "sess-h" });
  assert.deepEqual(body, {
    sessionKey: "claude:atlas:sess-h",
    turnRef: "u-1",
    usage: { model: "claude-opus", tokensIn: 50, tokensOut: 20, cacheRead: 3, costUsd: 0.25 },
  });
  assert.equal(usageFromHeadlessResult({ type: "result", uuid: "u" }, { harness: "claude", agent: "a", session: "s" }), null);
  assert.equal(usageFromHeadlessResult(null, { harness: "claude", agent: "a", session: "s" }), null);

  const direct = parseHeadlessResult(JSON.stringify(result));
  assert.equal(direct.uuid, "u-1");
  const noisy = `starting\n${JSON.stringify(result)}\n`;
  assert.equal(parseHeadlessResult(noisy).session_id, "sess-h");
  assert.equal(parseHeadlessResult(JSON.stringify([{ type: "system" }, result])).uuid, "u-1");
  assert.equal(parseHeadlessResult(""), null);
  assert.equal(parseHeadlessResult("not json"), null);
});

test("fresh fallback only on explicit invalid-resume signals", () => {
  assert.equal(isInvalidResumeSignal("No conversation found with session ID: abc"), true);
  assert.equal(isInvalidResumeSignal("", "Error: Failed to resume the conversation"), true);
  assert.equal(isInvalidResumeSignal("Failed to resume session abc"), true);
  assert.equal(isInvalidResumeSignal("rate limit exceeded", "exit 1"), false);
  assert.equal(isInvalidResumeSignal(null, undefined), false);
});

test("remember dedupes keys and evicts the oldest beyond max", () => {
  const seen = new Set();
  assert.equal(remember(seen, "a", 2), true);
  assert.equal(remember(seen, "a", 2), false);
  assert.equal(remember(seen, "b", 2), true);
  assert.equal(remember(seen, "c", 2), true);
  assert.equal(seen.has("a"), false);
  assert.equal(seen.has("b"), true);
  assert.equal(remember(seen, ""), true);
});

