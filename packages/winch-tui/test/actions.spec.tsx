import { test, expect } from "bun:test";
import { renderApp, createFakeServer, clone } from "./_helpers.tsx";

test("HITL resolve: form submits note, advances selection after removal, toasts and refetches", async () => {
  const server = createFakeServer({
    mutate: (s: any) => {
      const second = clone(s.queues.hitl[0]);
      second.id = "T-21";
      second.taskId = "T-21";
      second.title = "Second review";
      s.queues.hitl.push(second);
      s.queues.hitlTotal = 2;
      s.actionHandler = async (action: string, body: any) => {
        if (action !== "hitl-resolve") throw new Error(`unexpected ${action}`);
        s.queues.hitl = s.queues.hitl.filter((r: any) => r.id !== body.taskId);
        s.queues.hitlTotal = s.queues.hitl.length;
        return {
          ok: true,
          result: {
            task: { id: body.taskId, status: "done" },
            doneTasks: [{ id: body.taskId }],
            freedParents: [{ id: "S-1", status: "ready" }],
          },
        };
      };
    },
  });
  const app = await renderApp({ server });
  try {
    expect(app.frame()).toContain("HITL TASK T-20");
    await app.key("r");
    await app.wait("parked parents:");
    // Opening key must not leak into the prefilled note.
    expect(app.frame()).not.toContain("resolved by operatoror");
    await app.text("checked ok");
    await app.enter();
    await app.wait("Resolved T-20");
    await app.wait("HITL TASK T-21");
    expect(server.calls.actions.length).toBe(1);
    expect(server.calls.actions[0].action).toBe("hitl-resolve");
    expect(server.calls.actions[0].body).toEqual({ taskId: "T-20", note: "checked ok" });
    expect(server.calls.queues).toBeGreaterThan(1);
    expect(server.calls.backlog).toBeGreaterThan(1);
    expect(server.calls.activity).toBeGreaterThan(1);
    expect(app.frame()).not.toContain("Note (optional)");
  } finally {
    await app.dispose();
  }
});

test("assign: validates non-human harness, submits tags, surfaces no_route warning banner", async () => {
  const server = createFakeServer({
    mutate: (s: any) => {
      s.queues.hitl = [];
      s.queues.hitlTotal = 0;
      s.actionHandler = async (action: string, body: any) => {
        expect(action).toBe("assign");
        return {
          ok: true,
          result: {
            task: {
              id: body.id,
              status: "ready",
              assigneeAgent: body.agent,
              assigneeHarness: body.harness ?? null,
              tags: body.tags ?? [],
            },
            warning: { code: "no_route", message: "no dispatch route for builder@codex" },
          },
        };
      };
    },
  });
  const app = await renderApp({ server });
  try {
    await app.wait("Ready first");
    await app.key("a");
    await app.wait("Assign / unassign task");
    // Opening key must not leak into the prefilled agent field.
    expect(app.frame()).not.toContain("abuilder");
    await app.tab();
    for (let i = 0; i < 8; i++) await app.key("backspace");
    await app.enter();
    await app.wait("harness is required for a non-human assignment");
    expect(server.calls.actions.length).toBe(0);
    await app.text("codex");
    await app.enter();
    await app.wait("no_route");
    await app.wait("Assigned T-10");
    expect(server.calls.actions.length).toBe(1);
    expect(server.calls.actions[0].body).toEqual({
      id: "T-10",
      agent: "builder",
      harness: "codex",
      tags: ["code"],
    });
    expect(app.frame()).toContain("no_route");
    expect(app.frame()).not.toContain("Assign / unassign task");
  } finally {
    await app.dispose();
  }
});

test("webhook failed result opens nested W revoke stack; Esc unwinds one dialog and confirm removes both", async () => {
  const server = createFakeServer({
    mutate: (s: any) => {
      s.actionHandler = async (action: string, body: any) => {
        if (action === "webhook-test") {
          return {
            ok: true,
            result: { allOk: false, results: [{ ok: false, topic: "dispatch", id: "W-1", status: 500, error: "boom" }] },
          };
        }
        if (action === "webhook-revoke") {
          expect(body).toEqual({ id: "W-1", topic: "dispatch" });
          s.dispatch.webhooks = [];
          return { ok: true, result: { revoked: "dispatch/W-1" } };
        }
        throw new Error(`unexpected ${action}`);
      };
    },
  });
  const app = await renderApp({ server });
  try {
    await app.key("3");
    await app.wait("ENDPOINT");
    await app.key("w");
    await app.wait("Test webhook endpoint");
    expect(app.frame()).not.toContain("ww");
    await app.enter();
    await app.wait("Webhook test result");
    expect(app.frame()).toContain("× dispatch/W-1 HTTP 500");
    await app.key("W", { shift: true });
    await app.wait("Revoke webhook endpoint");
    await app.esc();
    await app.wait("Webhook test result");
    expect(app.frame()).not.toContain("Revoke webhook endpoint");
    await app.key("W", { shift: true });
    await app.wait("Revoke webhook endpoint");
    await app.enter();
    await app.wait("Revoked dispatch/W-1");
    expect(server.calls.actions.map((a: any) => a.action)).toEqual(["webhook-test", "webhook-revoke"]);
    await app.waitGone("Webhook test result");
    await app.waitGone("Revoke webhook endpoint");
    expect(app.frame()).toContain("No webhook endpoints");
  } finally {
    await app.dispose();
  }
});

test("capability verb: catalog hints, form submits validated args and opens result dialog", async () => {
  const server = createFakeServer({ mutate: (s: any) => { s.queues.hitl = []; s.queues.hitlTotal = 0; } });
  const app = await renderApp({ server });
  try {
    await app.wait("Ready first");
    await app.key("c");
    await app.wait("Run capability verb");
    expect(app.frame()).toContain("repo: bind, remote_add");
    expect(app.frame()).not.toContain("crepo");
    await app.text("repo");
    await app.tab();
    await app.text("bind");
    await app.tab();
    await app.tab();
    await app.key("backspace");
    await app.key("backspace");
    await app.text('{"remote":"https://example.test/repo.git"}');
    await app.enter();
    await app.wait("Capability verb result");
    await app.wait("repo.bind completed · T-10");
    expect(server.calls.actions.length).toBe(1);
    expect(server.calls.actions[0]).toEqual({
      action: "capability-verb",
      body: { capability: "repo", verb: "bind", itemId: "T-10", args: { remote: "https://example.test/repo.git" } },
    });
    expect(app.frame()).toContain("ran: repo.bind");
    await app.esc();
    await app.waitGone("Capability verb result");
  } finally {
    await app.dispose();
  }
});

test("capability action refusal errors stay in the dialog and persist as a banner after Esc", async () => {
  const server = createFakeServer({
    mutate: (s: any) => {
      s.queues.hitl = [];
      s.queues.hitlTotal = 0;
      s.actionHandler = async () => {
        const err: any = new Error("repo: remote not registered");
        err.status = 409;
        err.code = "refused";
        throw err;
      };
    },
  });
  const app = await renderApp({ server });
  try {
    await app.wait("Ready first");
    await app.key("c");
    await app.wait("Run capability verb");
    await app.text("repo");
    await app.tab();
    await app.text("bind");
    await app.enter();
    await app.wait("refused (HTTP 409): repo: remote not registered");
    expect(app.frame()).toContain("Run capability verb");
    await app.esc();
    await app.wait("capability-verb failed");
    await app.wait("Esc dismiss");
    expect(app.frame()).toContain("refused (HTTP 409)");
    await app.esc();
    await app.waitGone("capability-verb failed");
  } finally {
    await app.dispose();
  }
});

test("resume gate confirm posts resume for selected blocked task", async () => {
  const server = createFakeServer();
  const app = await renderApp({ server });
  try {
    await app.key("g");
    await app.wait("Resume gate");
    expect(app.frame()).toContain("Resume this blocked gate for T-20?");
    await app.enter();
    await app.wait("Resumed gate T-20");
    expect(server.calls.actions[0]).toEqual({ action: "resume", body: { taskId: "T-20" } });
  } finally {
    await app.dispose();
  }
});

test("resume gate is reachable from Backlog for blocked gate tasks absent from Queues", async () => {
  const server = createFakeServer({
    mutate: (s: any) => {
      s.queues.hitl = [];
      s.queues.hitlTotal = 0;
      s.backlog.epics[0].stories[0].tasks.push({
        id: "T-30", kind: "task", title: "Release gate", status: "blocked", priority: 1,
        description: "Awaiting release", acceptance: "", assigneeAgent: "builder", assigneeHarness: "codex",
        gateType: "release", capabilities: ["release"], attemptCount: 1, artifacts: [], recentEvents: [],
        deps: { outgoing: [], incoming: [] }, children: [],
      });
    },
  });
  const app = await renderApp({ server });
  try {
    await app.key("2");
    await app.wait("Epic one");
    for (let i = 0; i < 4; i++) await app.key("j");
    await app.wait("Awaiting release");
    await app.key("g");
    await app.wait("Resume gate");
    expect(app.frame()).toContain("Resume this blocked gate for T-30?");
    await app.enter();
    await app.wait("Resumed gate T-30");
    expect(server.calls.actions[0]).toEqual({ action: "resume", body: { taskId: "T-30" } });
  } finally {
    await app.dispose();
  }
});

test("capability verb validates required fields and JSON args before posting", async () => {
  const server = createFakeServer({ mutate: (s: any) => { s.queues.hitl = []; s.queues.hitlTotal = 0; } });
  const app = await renderApp({ server });
  try {
    await app.wait("Ready first");
    await app.key("c");
    await app.wait("Run capability verb");
    await app.enter();
    await app.wait("capability is required");
    expect(server.calls.actions.length).toBe(0);
    await app.text("repo");
    await app.tab();
    await app.text("bind");
    await app.tab();
    await app.tab();
    await app.key("backspace");
    await app.key("backspace");
    await app.text("not json");
    await app.enter();
    await app.wait("args must be valid JSON");
    expect(server.calls.actions.length).toBe(0);
    await app.esc();
    await app.waitGone("Args (JSON object)");
  } finally {
    await app.dispose();
  }
});

test("pending action can close; duplicate target reports Action in progress until original settles", async () => {
  let settle!: (v: any) => void;
  const server = createFakeServer({
    mutate: (s: any) => {
      s.actionHandler = () => new Promise((resolve) => { settle = resolve; });
    },
  });
  const app = await renderApp({ server });
  try {
    await app.key("r");
    await app.wait("parked parents:");
    await app.enter();
    await app.wait("action in flight — Esc returns to the console");
    await app.esc();
    await app.waitGone("parked parents:");
    await app.key("r");
    await app.wait("Action in progress");
    expect(app.frame()).toContain("hitl-resolve is already in flight for this target");
    await app.esc();
    settle({
      ok: true,
      result: {
        task: { id: "T-20", status: "done" },
        doneTasks: [{ id: "T-20" }],
        freedParents: [{ id: "S-1", status: "ready" }],
      },
    });
    await app.wait("Resolved T-20");
    await app.key("r");
    await app.wait("parked parents:");
  } finally {
    await app.dispose();
  }
});
