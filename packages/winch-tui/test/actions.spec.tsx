import { test, expect } from "bun:test";
import { renderApp, createFakeServer, clone } from "./helpers.tsx";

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
    // opening key must not leak into the note input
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

test("assign: validates non-human harness, submits capabilities, surfaces no_route warning banner", async () => {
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
              capabilities: body.capabilities ?? [],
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
    // no leaked opening key in prefilled agent field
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
      capabilities: ["code"],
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

test("merge-detect repo prefill, preview then apply confirmation posts dryRun true then false", async () => {
  const server = createFakeServer({
    mutate: (s: any) => {
      s.queues.hitl = [];
      s.queues.hitlTotal = 0;
      s.actionHandler = async (action: string, body: any) => {
        expect(action).toBe("merge-detect");
        return {
          ok: true,
          result: {
            dryRun: Boolean(body.dryRun),
            repoPath: body.repoPath,
            doneTasks: body.dryRun ? [] : [{ id: "T-10" }],
            skipped: [{ id: "T-11" }],
            reopenedTasks: [],
            closedEpics: [],
            tagged: [],
          },
        };
      };
    },
  });
  const app = await renderApp({ server, repo: "/srv/winch" });
  try {
    await app.wait("Ready first");
    await app.key("m");
    await app.wait("Merge-detect preview");
    expect(app.frame()).toContain("/srv/winch");
    await app.enter();
    await app.wait("Merge-detect preview");
    await app.wait("apply merges");
    expect(server.calls.actions[0].body).toEqual({ repoPath: "/srv/winch", dryRun: true });
    await app.key("A", { shift: true });
    await app.wait("Apply merge outcomes");
    await app.enter();
    await app.wait("Merge-detect applied");
    expect(server.calls.actions[1].body).toEqual({ repoPath: "/srv/winch", dryRun: false });
    expect(app.frame()).toContain("doneTasks: T-10");
    await app.esc();
    await app.waitGone("Merge-detect applied");
  } finally {
    await app.dispose();
  }
});

test("merge/action refusal errors stay in the dialog and persist as a banner after Esc", async () => {
  const server = createFakeServer({
    mutate: (s: any) => {
      s.actionHandler = async () => {
        const err: any = new Error("another repo action is in progress");
        err.status = 409;
        err.code = "action_in_progress";
        throw err;
      };
    },
  });
  const app = await renderApp({ server });
  try {
    await app.key("r");
    await app.wait("parked parents:");
    await app.enter();
    await app.wait("action_in_progress (HTTP 409): another repo action is in progress");
    expect(app.frame()).toContain("Resolve HITL");
    await app.esc();
    await app.wait("hitl-resolve failed");
    await app.wait("Esc dismiss");
    expect(app.frame()).toContain("action_in_progress (HTTP 409)");
    await app.esc();
    await app.waitGone("hitl-resolve failed");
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

test("merge-detect validates required and absolute repo paths before posting", async () => {
  const server = createFakeServer({ mutate: (s: any) => { s.queues.hitl = []; s.queues.hitlTotal = 0; } });
  const app = await renderApp({ server });
  try {
    await app.key("m");
    await app.wait("Merge-detect preview");
    await app.enter();
    await app.wait("repoPath is required (path on the winch daemon host)");
    expect(server.calls.actions.length).toBe(0);
    await app.text("relative/path");
    await app.enter();
    await app.wait("repoPath must be an absolute path on the winch daemon host");
    expect(server.calls.actions.length).toBe(0);
    await app.esc();
    await app.waitGone("Merge-detect preview");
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
    // busy cleared: action form opens again
    await app.key("r");
    await app.wait("parked parents:");
  } finally {
    await app.dispose();
  }
});
