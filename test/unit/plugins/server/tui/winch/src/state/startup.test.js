import { test } from "node:test";
import assert from "node:assert/strict";
import { minSnapshotCursor, missingTokenError, describeStartupError, startupErrorView } from "../../../../../../../../plugins/server/tui/winch/src/state/startup.ts";

test("minSnapshotCursor picks minimum present cursor and ignores missing", () => {
  assert.equal(minSnapshotCursor(null), 0);
  assert.equal(minSnapshotCursor({ queues: { cursor: 9 }, backlog: { cursor: 4 }, dispatch: {}, activity: { cursor: 12 }, events: { cursor: 50 } }), 4);
  assert.equal(minSnapshotCursor({ queues: { cursor: 0 } }), 0);
  assert.equal(minSnapshotCursor({ queues: {} }), 0);
});

test("missing token and startup error views classify operator failures", () => {
  const missing = missingTokenError("", "http://127.0.0.1:38292");
  assert.equal(missing.code, "missing_token");
  assert.match(missing.title, /WINCH_BEARER/);
  assert.equal(missingTokenError("  ", "x").code, "missing_token");
  assert.equal(missingTokenError("tok", "x"), null);

  const viewMissing = startupErrorView({ token: "", error: null, baseUrl: "http://127.0.0.1:38292" });
  assert.equal(viewMissing.code, "missing_token");
  assert.match(viewMissing.hint, /WINCH_BEARER/);
  assert.equal(startupErrorView({ token: "tok", error: null, baseUrl: "x" }), null);

  const expectCode = (err, code, title) => {
    const view = startupErrorView({ token: "tok", error: err, baseUrl: "http://127.0.0.1:38292" });
    assert.equal(view.code, code);
    assert.match(view.title, title);
    assert.equal(view.retryable, true);
    return view;
  };
  const disabled = expectCode({ status: 503, code: "operator_disabled", message: "operator disabled" }, "operator_disabled", /disabled/);
  assert.match(disabled.hint, /WINCH_BEARER/);
  const unauthorized = expectCode({ status: 401, code: "unauthorized", message: "bad token" }, "unauthorized", /rejected/);
  assert.match(unauthorized.hint, /matches the daemon's WINCH_BEARER/);
  const identity = expectCode({ status: 400, code: "invalid_identity", message: "reserved layer" }, "invalid_identity", /identity/);
  assert.match(identity.hint, /WINCH_OPERATOR_AGENT/);
  const forbidden = expectCode({ status: 403, code: "forbidden", message: "host" }, "forbidden", /refused/);
  assert.match(forbidden.hint, /local daemon/);
  const net = expectCode({ status: 0, code: "network_error", message: "cannot reach" }, "network_error", /Cannot reach/);
  assert.match(net.hint, /winch serve --mcp http/);
  expectCode({ status: 0, code: "aborted", message: "aborted" }, "unreachable", /Cannot reach/);
  const other = expectCode({ status: 500, code: "internal_error", message: "boom" }, "internal_error", /failed/);
  assert.equal(other.status, 500);
});

test("describeStartupError recognizes invalid identity from message hint and defaults", () => {
  const err = describeStartupError({ status: 400, message: "identity rejected" });
  assert.equal(err.code, "invalid_identity");
  const raw = describeStartupError("boom", { baseUrl: "http://x" });
  assert.equal(raw.code, "error");
  assert.match(raw.message, /boom/);
});
