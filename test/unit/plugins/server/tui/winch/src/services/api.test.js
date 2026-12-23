import { test } from "node:test";
import assert from "node:assert/strict";
import { createApiClient, OperatorApiError } from "../../../../../../../../plugins/server/tui/winch/src/services/api.ts";

function recorder(handler) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init, headers: init.headers ?? {}, method: init.method ?? "GET", body: init.body });
    return handler(String(url), init);
  };
  return { calls, fetchImpl };
}

function jsonResponse(status, payload) {
  return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
}

test("every REST request carries the operator bearer and identity headers", async () => {
  const { calls, fetchImpl } = recorder(() => jsonResponse(200, { ok: true }));
  const api = createApiClient({ baseUrl: "http://127.0.0.1:38292/", token: "tok_secret", agent: "operator", session: "ses_abc", fetchImpl });
  await api.getQueues(20);
  await api.getBacklog("E-1");
  await api.getDispatch(50);
  await api.getActivity(10, 20);
  await api.getEvents(5, 200);
  await api.getCapabilities();
  await api.search("foo bar", 5);
  await api.postAction("assign", { id: "T-1", agent: "builder" });
  assert.equal(calls.length, 8);
  for (const call of calls) {
    assert.equal(call.headers.authorization, "Bearer tok_secret");
    assert.equal(call.headers["x-winch-operator-agent"], "operator");
    assert.equal(call.headers["x-winch-operator-session"], "ses_abc");
    assert.ok(!call.url.includes("tok_secret"), "token must never appear in URL");
    assert.ok(!call.url.includes("authorization"), "auth must never appear in query");
  }
  assert.equal(calls[0].url, "http://127.0.0.1:38292/operator/queues?limit=20");
  assert.equal(calls[1].url, "http://127.0.0.1:38292/operator/backlog?epicId=E-1");
  assert.equal(calls[2].url, "http://127.0.0.1:38292/operator/dispatch?deliveryLimit=50");
  assert.equal(calls[3].url, "http://127.0.0.1:38292/operator/activity?usageLimit=10&attemptLimit=20");
  assert.equal(calls[4].url, "http://127.0.0.1:38292/operator/events?since=5&limit=200");
  assert.equal(calls[5].url, "http://127.0.0.1:38292/operator/capabilities");
  assert.equal(calls[6].url, "http://127.0.0.1:38292/operator/search?q=foo+bar&limit=5");
  assert.equal(calls[7].url, "http://127.0.0.1:38292/operator/actions/assign");
  assert.equal(calls[7].method, "POST");
  assert.equal(calls[7].headers["content-type"], "application/json");
  assert.deepEqual(JSON.parse(calls[7].body), { id: "T-1", agent: "builder" });
});

test("SSE stream uses headers, not query tokens, and Last-Event-ID when provided", async () => {
  const { calls, fetchImpl } = recorder(() => new Response("", { status: 200, headers: { "content-type": "text/event-stream" } }));
  const api = createApiClient({ baseUrl: "http://127.0.0.1:38292", token: "tok_secret", agent: "op", session: "ses_1", fetchImpl });
  await api.openStream({ since: 12 });
  await api.openStream({ since: 12, lastEventId: 15 });
  assert.equal(calls[0].url, "http://127.0.0.1:38292/operator/stream?since=12");
  assert.equal(calls[0].headers.accept, "text/event-stream");
  assert.equal(calls[0].headers.authorization, "Bearer tok_secret");
  assert.equal(calls[0].headers["x-winch-operator-agent"], "op");
  assert.equal(calls[0].headers["x-winch-operator-session"], "ses_1");
  assert.equal(calls[1].headers["last-event-id"], "15");
  assert.ok(!calls[0].url.includes("tok_secret"));
  assert.ok(!calls[0].url.includes("partner"));
});

test("operator API error shape maps status/code/message/extra", async () => {
  const { fetchImpl } = recorder(() => jsonResponse(409, { error: { code: "refused", message: "repo: capability is off", verb: "bind" } }));
  const api = createApiClient({ baseUrl: "http://127.0.0.1:38292", token: "t", agent: "op", session: "s", fetchImpl });
  await assert.rejects(() => api.postAction("capability-verb", { capability: "repo", verb: "bind" }), (err) => {
    assert.ok(err instanceof OperatorApiError);
    assert.equal(err.status, 409);
    assert.equal(err.code, "refused");
    assert.equal(err.message, "repo: capability is off");
    assert.deepEqual(err.extra, { verb: "bind" });
    return true;
  });
});

test("unauthorized, forbidden, operator_disabled and invalid identity surfaces", async () => {
  const expectErr = async (status, payload, code, message) => {
    const { fetchImpl } = recorder(() => jsonResponse(status, payload));
    const api = createApiClient({ baseUrl: "http://127.0.0.1:38292", token: "t", agent: "op", session: "s", fetchImpl });
    await assert.rejects(() => api.getQueues(), (err) => {
      assert.equal(err.status, status);
      assert.equal(err.code, code);
      if (message) assert.equal(err.message, message);
      return true;
    });
  };
  await expectErr(401, { error: { code: "unauthorized", message: "bad token" } }, "unauthorized", "bad token");
  await expectErr(403, { error: { code: "forbidden", message: "non-local host" } }, "forbidden", "non-local host");
  await expectErr(503, { error: { code: "operator_disabled", message: "operator surface disabled" } }, "operator_disabled");
  await expectErr(400, { error: { code: "invalid_identity", message: "bad agent" } }, "invalid_identity", "bad agent");
  await expectErr(401, null, "unauthorized");
});

test("network failure and abort map to stable local error codes", async () => {
  const apiNet = createApiClient({
    baseUrl: "http://127.0.0.1:38292", token: "t", agent: "op", session: "s",
    fetchImpl: async () => { throw new TypeError("connection refused"); },
  });
  await assert.rejects(() => apiNet.getQueues(), (err) => {
    assert.equal(err.code, "network_error");
    assert.equal(err.status, 0);
    assert.match(err.message, /cannot reach winch/);
    return true;
  });
  const apiAbort = createApiClient({
    baseUrl: "http://127.0.0.1:38292", token: "t", agent: "op", session: "s",
    fetchImpl: async () => { const e = new Error("aborted"); e.name = "AbortError"; throw e; },
  });
  await assert.rejects(() => apiAbort.openStream({ signal: new AbortController().signal }), (err) => {
    assert.equal(err.code, "aborted");
    assert.equal(err.status, 0);
    return true;
  });
});

test("missing identity headers are rejected client-side before fetch", async () => {
  let fetched = false;
  const api = createApiClient({
    baseUrl: "http://127.0.0.1:38292", token: "t", agent: "", session: "s",
    fetchImpl: async () => { fetched = true; return jsonResponse(200, {}); },
  });
  await assert.rejects(() => api.getQueues(), (err) => {
    assert.equal(err.code, "invalid_identity");
    assert.equal(err.status, 400);
    return true;
  });
  assert.equal(fetched, false);
});
