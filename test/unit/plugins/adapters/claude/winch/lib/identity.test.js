// identity.test.js — whole-pair tool-call stamping.
import test from "node:test";
import assert from "node:assert/strict";
import {
  armsUsage,
  carriesItemId,
  isWinchTool,
  resolveAgent,
  stampToolCallEvent,
} from "../../../../../../../plugins/adapters/claude/winch/lib/identity.js";

test("identity stamp overwrites the whole pair and blanks unknown values", () => {
  const e = {
    tool: "mcp__winch__backlog_get",
    taskId: "T-1",
    winch_agent: "spoof",
    winch_session: "spoof-s",
    winch_consumer: "spoof-c",
    winch_instance: "spoof-i",
  };
  const stamped = stampToolCallEvent(e, { agent: "atlas", session: "sess-1", consumerId: "claude:host", instanceId: "exec-1" });
  assert.equal(stamped.winch_agent, "atlas");
  assert.equal(stamped.winch_session, "sess-1");
  assert.equal(stamped.winch_consumer, "claude:host");
  assert.equal(stamped.winch_instance, "exec-1");
  assert.equal(stamped.taskId, "T-1");
  assert.equal(e.winch_agent, "spoof", "original event not mutated");

  const blank = stampToolCallEvent(e, { agent: "", session: null });
  assert.equal(blank.winch_agent, "");
  assert.equal(blank.winch_session, "");
  assert.equal(blank.winch_consumer, "");

  assert.equal(isWinchTool("mcp__winch__x"), true);
  assert.equal(isWinchTool("mcp__plugin_winch_winch__x"), true);
  assert.equal(isWinchTool("mcp__other__x"), false);
  assert.equal(resolveAgent("atlas", "env"), "atlas");
  assert.equal(resolveAgent(null, "env"), "env");
  assert.equal(resolveAgent(" ", " env "), "env");
  assert.equal(carriesItemId({ taskId: "T" }), true);
  assert.equal(carriesItemId({ id: "  " }), false);
  assert.equal(carriesItemId({}), false);
  assert.equal(armsUsage({ tool: "mcp__winch__backlog_get", task_id: "T" }), true);
  assert.equal(armsUsage({ tool: "mcp__plugin_winch_winch__backlog_accept_wake", admissionId: "A" }), true);
  assert.equal(armsUsage({ tool: "mcp__winch__backlog_list" }), false);
  assert.equal(armsUsage({ tool: "mcp__other__backlog_accept_wake" }), false);
});

