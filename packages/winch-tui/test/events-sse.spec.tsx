import { test, expect } from "bun:test";
import { renderApp, createFakeServer, NOW } from "./helpers.tsx";

test("events: live item ingestion, pause buffers, resume applies, unseen badge clears on visit", async () => {
  const app = await renderApp();
  try {
    await app.key("5");
    await app.wait("task.ready");
    expect(app.frame()).toContain("following");
    // Pause, then item arrives and is buffered, not shown in feed.
    await app.key("p");
    await app.wait("paused · 0 buffered");
    app.server.pushItem({
      id: 102, kind: "task.done", at: NOW - 1000,
      item: { id: "T-10", kind: "task", title: "Ready first", status: "done" },
      fromStatus: "ready", toStatus: "done", actor: "agent", note: "finished",
    });
    await app.wait("paused · 1 buffered");
    expect(app.frame()).not.toContain("task.done");
    // Resume applies the buffer in order and toasts.
    await app.key("p");
    await app.wait("resumed event ingestion (1 buffered applied)");
    await app.wait("task.done");
    expect(app.frame()).toContain("finished");
    // Leaving Events then receiving an event marks Events tab unseen.
    await app.key("1");
    await app.wait("HITL TASK T-20");
    app.server.pushItem({
      id: 103, kind: "task.blocked", at: NOW - 500,
      item: { id: "T-11", kind: "task", title: "Ready second", status: "blocked" },
      fromStatus: "ready", toStatus: "blocked", actor: "agent", note: "needs human",
    });
    await app.wait("5 Events ●");
    await app.key("5");
    await app.wait("task.blocked");
    await app.waitGone("5 Events ●");
    expect(app.frame()).toContain("needs human");
  } finally {
    await app.dispose();
  }
});

test("events detail opens links, Enter jumps into Backlog item, history restores event view", async () => {
  const app = await renderApp({ width: 120, height: 35 });
  try {
    await app.key("5");
    await app.wait("task.ready");
    // Latest event 101 is selected; choose older 100 via k? selection starts last: 101 (T-11).
    await app.key("k");
    await app.sleep(20);
    await app.enter();
    await app.wait("EVENT #100 task.ready");
    expect(app.frame()).toContain("ITEM LINKS (jump to Backlog)");
    expect(app.frame()).toContain("ENVELOPE");
    await app.enter();
    await app.wait("Task description for jump");
    // Alt+Left goes back to Events snapshot
    await app.key("left", { meta: true });
    await app.wait("task.ready");
    expect(app.frame()).toContain("p pause");
    // Alt+Right returns to the jumped Backlog item detail
    await app.key("right", { meta: true });
    await app.wait("Task description for jump");
  } finally {
    await app.dispose();
  }
});

test("events filters support kind prefix and field filters via / modal", async () => {
  const app = await renderApp();
  try {
    await app.key("5");
    await app.wait("task.ready");
    await app.key("/");
    await app.wait("Filter Events");
    await app.text("task.done");
    // kindFilter is the first field; Enter applies it
    await app.enter();
    await app.wait("kind:task.done");
    await app.wait("No events match the filters");
    await app.key("x");
    await app.waitGone("kind:task.done");
    await app.wait("task.ready");
  } finally {
    await app.dispose();
  }
});

test("help dialog opens with ? and closes with Esc/Enter", async () => {
  const app = await renderApp();
  try {
    await app.key("?", { shift: true }).catch(async () => app.key("?"));
    await app.wait("shortcuts by layer");
    expect(app.frame()).toContain("Help");
    await app.esc();
    await app.waitGone("shortcuts by layer");
    await app.key("?");
    await app.wait("shortcuts by layer");
    await app.enter();
    await app.waitGone("shortcuts by layer");
  } finally {
    await app.dispose();
  }
});

test("startup missing token screen retries through reloadConfig into ready console", async () => {
  let calls = 0;
  const app = await renderApp({
    token: "",
    waitText: "Operator token missing",
    reloadConfig: () => {
      calls += 1;
      return {
        baseUrl: "http://127.0.0.1:38292",
        token: "tok_env",
        agent: "operator",
        session: "ses_test",
        repo: null,
      };
    },
  });
  try {
    const frame = app.frame();
    expect(frame).toContain("Operator token missing");
    expect(frame).toContain("WINCH_OPERATOR_TOKEN");
    expect(frame).toContain("Enter");
    await app.enter();
    await app.wait("1 Queues");
    expect(calls).toBe(1);
    expect(app.frame()).toContain("HITL TASK T-20");
  } finally {
    await app.dispose();
  }
});

test("SSE item/invalidate debounce refetch scopes; reset refetches all and shows toast", async () => {
  const app = await renderApp({ refetchDebounceMs: 80 });
  try {
    await app.wait("● live");
    const base = { ...app.server.calls };
    app.server.pushItem({
      id: 102, kind: "task.done", at: NOW,
      item: { id: "T-10", kind: "task", title: "Ready first", status: "done" },
      fromStatus: "ready", toStatus: "done", actor: "agent", note: "done",
    });
    app.server.pushItem({
      id: 103, kind: "task.done", at: NOW,
      item: { id: "T-11", kind: "task", title: "Ready second", status: "done" },
      fromStatus: "ready", toStatus: "done", actor: "agent", note: "done",
    });
    await app.sleep(25);
    expect(app.server.calls.queues).toBe(base.queues);
    await app.sleep(120);
    expect(app.server.calls.queues).toBe(base.queues + 1);
    expect(app.server.calls.backlog).toBe(base.backlog + 1);
    expect(app.server.calls.activity).toBe(base.activity + 1);
    expect(app.server.calls.dispatch).toBe(base.dispatch);
    expect(app.frame()).toContain("5 Events ●");

    const beforeInv = { ...app.server.calls };
    app.server.pushInvalidate(["dispatch", "activity", "bogus"]);
    await app.sleep(140);
    expect(app.server.calls.dispatch).toBe(beforeInv.dispatch + 1);
    expect(app.server.calls.activity).toBe(beforeInv.activity + 1);
    expect(app.server.calls.queues).toBe(beforeInv.queues);

    const beforeReset = { ...app.server.calls };
    app.server.pushReset("cursor_expired", 150);
    await app.sleep(160);
    expect(app.server.calls.queues).toBe(beforeReset.queues + 1);
    expect(app.server.calls.backlog).toBe(beforeReset.backlog + 1);
    expect(app.server.calls.dispatch).toBe(beforeReset.dispatch + 1);
    expect(app.server.calls.activity).toBe(beforeReset.activity + 1);
    expect(app.server.calls.events).toBe(beforeReset.events + 1);
    expect(app.frame()).toContain("stream reset (cursor_expired)");
    expect(app.frame()).toContain("evt 150");
  } finally {
    await app.dispose();
  }
});

test("SSE silence degrades the stream after degradedAfterMs and shows warning toast once", async () => {
  const app = await renderApp({ streamOptions: { degradedAfterMs: 60, backoffMinMs: 5000, backoffMaxMs: 5000 } });
  try {
    await app.wait("● live");
    await app.sleep(180);
    await app.wait("SSE stream degraded after 30s of silence");
    expect(app.frame()).toContain("● degraded");
  } finally {
    await app.dispose();
  }
});
