import test from "node:test";
import assert from "node:assert/strict";
import { isWinchTool, stampWinchIdentity, stampWinchEvent } from "../../../../../../plugins/adapters/opencode/winch/identity.js";

test("isWinchTool matches winch names and rejects non-strings and other tools", () => {
  assert.equal(isWinchTool("winch__backlog_claim"), true);
  assert.equal(isWinchTool("winch_backlog_claim"), true);
  assert.equal(isWinchTool("mcp__winch__backlog_get"), true);
  assert.equal(isWinchTool("mcp__plugin_winch_winch__backlog_get"), true);
  assert.equal(isWinchTool("prefix_winch"), false);
  assert.equal(isWinchTool("winch"), false);
  assert.equal(isWinchTool("winch__"), false);
  assert.equal(isWinchTool("my_winch_tool"), false);
  assert.equal(isWinchTool("mcp__other__winch__backlog_get"), false);
  assert.equal(isWinchTool("read"), false);
  assert.equal(isWinchTool(""), false);
  assert.equal(isWinchTool(null), false);
  assert.equal(isWinchTool(undefined), false);
  assert.equal(isWinchTool(42), false);
});

test("stampWinchIdentity returns false and leaves non-winch calls untouched", () => {
  const output = { args: { path: "src/index.js" } };
  assert.equal(stampWinchIdentity({ tool: "read", sessionID: "ses_1" }, output, { agent: "builder" }), false);
  assert.deepEqual(output.args, { path: "src/index.js" });
  assert.equal(stampWinchIdentity({ tool: "read" }, null, { agent: "builder" }), false);
});

test("stampWinchIdentity stamps identity while preserving existing args", () => {
  const output = { args: { taskId: "TASK-1", capabilities: ["go"] } };
  assert.equal(
    stampWinchIdentity(
      { tool: "winch__backlog_claim", sessionID: "ses_1" },
      output,
      { agent: "builder", consumerId: "cons_1", instanceId: "exec_1" },
    ),
    true,
  );
  assert.deepEqual(output.args, {
    taskId: "TASK-1",
    capabilities: ["go"],
    winch_agent: "builder",
    winch_session: "ses_1",
    winch_consumer: "cons_1",
    winch_instance: "exec_1",
  });
});

test("stampWinchIdentity creates args when missing or null", () => {
  const missing = {};
  assert.equal(stampWinchIdentity({ tool: "winch__backlog_get", sessionID: "ses_1" }, missing, { agent: "builder" }), true);
  assert.deepEqual(missing.args, {
    winch_agent: "builder",
    winch_session: "ses_1",
    winch_consumer: "",
    winch_instance: "",
  });
  const nullArgs = { args: null };
  stampWinchIdentity({ tool: "winch__backlog_get", sessionID: "ses_2" }, nullArgs);
  assert.deepEqual(nullArgs.args, {
    winch_agent: "",
    winch_session: "ses_2",
    winch_consumer: "",
    winch_instance: "",
  });
});

test("stampWinchIdentity overwrites a model-supplied identity pair and blanks unknown agent", () => {
  const output = {
    args: {
      taskId: "TASK-1",
      winch_agent: "forged",
      winch_session: "forged",
      winch_consumer: "forged",
      winch_instance: "forged",
    },
  };
  stampWinchIdentity(
    { tool: "winch__backlog_claim", sessionID: "ses_1" },
    output,
    { agent: null, consumerId: null, instanceId: null },
  );
  assert.deepEqual(output.args, {
    taskId: "TASK-1",
    winch_agent: "",
    winch_session: "ses_1",
    winch_consumer: "",
    winch_instance: "",
  });
  const noSession = { args: {} };
  stampWinchIdentity({ tool: "winch__backlog_claim" }, noSession, { agent: "" });
  assert.equal(noSession.args.winch_agent, "");
  assert.equal(noSession.args.winch_session, "");
});

test("stampWinchEvent returns false and leaves non-winch events untouched", () => {
  const event = { tool: "read", sessionID: "ses_1", input: { path: "x" } };
  assert.equal(stampWinchEvent(event, "builder"), false);
  assert.deepEqual(event, { tool: "read", sessionID: "ses_1", input: { path: "x" } });
  assert.equal(stampWinchEvent({}, "builder"), false);
});

test("stampWinchEvent stamps the event input in place and preserves fields", () => {
  const input = { taskId: "TASK-1", winch_agent: "forged", winch_session: "forged" };
  const event = { tool: "winch_backlog_claim", sessionID: "ses_7", input };
  assert.equal(stampWinchEvent(event, "build", "cons_7", "exec_7"), true);
  assert.equal(event.input, input);
  assert.deepEqual(input, {
    taskId: "TASK-1",
    winch_agent: "build",
    winch_session: "ses_7",
    winch_consumer: "cons_7",
    winch_instance: "exec_7",
  });
});

test("stampWinchEvent creates input when absent or non-object and blanks unknown agent", () => {
  const missing = { tool: "winch_backlog_get", sessionID: "ses_8" };
  assert.equal(stampWinchEvent(missing, null), true);
  assert.deepEqual(missing.input, {
    winch_agent: "",
    winch_session: "ses_8",
    winch_consumer: "",
    winch_instance: "",
  });
  const scalar = { tool: "winch_backlog_get", sessionID: "ses_9", input: "not-an-object" };
  assert.equal(stampWinchEvent(scalar, "build"), true);
  assert.deepEqual(scalar.input, {
    winch_agent: "build",
    winch_session: "ses_9",
    winch_consumer: "",
    winch_instance: "",
  });
  const noSession = { tool: "winch_backlog_get" };
  stampWinchEvent(noSession, undefined);
  assert.equal(noSession.input.winch_agent, "");
  assert.equal(noSession.input.winch_session, "");
});
