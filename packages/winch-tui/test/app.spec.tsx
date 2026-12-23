import { test, expect } from "bun:test";
import { renderApp, createFakeServer, clone } from "./helpers.tsx";

test("landing chooses HITL once when hitlTotal > 0, shows numbered tabs, badges and sub-tabs", async () => {
  const app = await renderApp();
  try {
    const frame = app.frame();
    expect(frame).toContain("1 Queues");
    expect(frame).toContain("2 Backlog");
    expect(frame).toContain("3 Dispatch");
    expect(frame).toContain("4 Activity");
    expect(frame).toContain("5 Events");
    expect(frame).toContain("HITL");
    expect(frame).toContain("Ready");
    expect(frame).toContain("Human review");
    // HITL count badge and queue badge appear in tabs
    expect(frame).toContain("Queues 2+1");
    // At >=100 cols detail pane is beside list
    expect(frame).toContain("HITL TASK T-20");
    expect(frame).toContain("ARTIFACTS (review target first)");
    // no left rail / Ctrl+B chrome
    expect(frame).not.toContain("Ctrl+B");
    expect(app.server.calls.queues).toBe(1);
    expect(app.server.calls.streams).toBe(1);
  } finally {
    await app.dispose();
  }
});

test("landing chooses Ready once when hitlTotal is zero and remembers sub-tabs per view", async () => {
  const server = createFakeServer({ mutate: (s: any) => { s.queues.hitl = []; s.queues.hitlTotal = 0; } });
  const app = await renderApp({ server });
  try {
    expect(app.frame()).toContain("Ready first");
    expect(app.frame()).not.toContain("Human review");
    // Switch to Ready HITL via ] and back with [
    await app.key("]");
    await app.wait("Nothing is waiting on a human decision");
    await app.key("[");
    await app.wait("Ready first");
    // Go Dispatch, sub-tab defaults Endpoints, change to Deliveries
    await app.key("3");
    await app.wait("Dispatch");
    await app.wait("Endpoints");
    await app.key("]");
    await app.wait("dead");
    // Go away and back; Dispatch remembers Deliveries
    await app.key("2");
    await app.wait("Epic one");
    await app.key("3");
    await app.wait("boom");
    expect(app.frame()).toContain("Deliveries");
  } finally {
    await app.dispose();
  }
});

test("adaptive detail uses side pane at wide widths and overlay below 100 cols, Esc restores list selection", async () => {
  const narrow = await renderApp({ width: 80, height: 30 });
  try {
    expect(narrow.frame()).toContain("Human review");
    expect(narrow.frame()).not.toContain("HITL TASK T-20");
    await narrow.enter();
    await narrow.wait("HITL TASK T-20");
    expect(narrow.frame()).toContain("Esc back to list");
    await narrow.esc();
    await narrow.waitGone("HITL TASK T-20");
    expect(narrow.frame()).toContain("Human review");
    // Resize to wide: detail side pane appears
    await narrow.resize(120, 35);
    await narrow.wait("HITL TASK T-20");
    expect(narrow.frame()).toContain("PARKED PARENTS");
  } finally {
    await narrow.dispose();
  }

  const wide = await renderApp({ width: 120, height: 35 });
  try {
    expect(wide.frame()).toContain("HITL TASK T-20");
    await wide.tab();
    await wide.wait("Esc list");
  } finally {
    await wide.dispose();
  }
});

test("PALETTE: Ctrl+P fuzzy groups, disabled action, item search jump, history back/forward", async () => {
  const server = createFakeServer({
    mutate: (s: any) => {
      s.queues.hitl[0].epicId = null;
      s.searchItems = [
        { id: "T-10", kind: "task", title: "Ready first", status: "ready", terminal: false },
        { id: "T-99", kind: "task", title: "Done task", status: "done", terminal: true },
      ];
    },
  });
  const app = await renderApp({ server });
  try {
    await app.key("p", { ctrl: true });
    await app.wait("Command palette");
    expect(app.frame()).toContain("Go to");
    await app.text("revoke");
    await app.sleep(120);
    await app.wait("Revoke endpoint");
    expect(app.frame()).toContain("unavailable");
    await app.enter();
    // disabled entry did not open anything; palette remains
    expect(app.frame()).toContain("Command palette");
    // Clear query with repeated backspace and search for item title
    for (let i = 0; i < 6; i++) await app.key("backspace");
    await app.text("first");
    await app.wait("Ready first");
    expect(app.frame()).toContain("ready");
    expect(server.calls.searches.some((s: any) => s.q === "first")).toBe(true);
    await app.enter();
    // jumps to Backlog and opens item detail at wide width
    await app.wait("Task description for jump");
    expect(app.frame()).toContain("2 Backlog");
    await app.key("left", { meta: true });
    await app.wait("HITL TASK T-20");
    expect(server.calls.searches.length).toBeGreaterThan(0);
    await app.key("right", { meta: true });
    await app.wait("Task description for jump");
  } finally {
    await app.dispose();
  }
});

test("filters: / opens form filter, applies, x clears, s cycles status", async () => {
  const app = await renderApp();
  try {
    await app.key("/");
    await app.wait("Filter Queues");
    await app.text("review");
    await app.enter();
    await app.wait("text:review");
    await app.key("x");
    await app.waitGone("text:review");
    await app.key("s");
    await app.sleep(20);
    expect(app.frame()).toContain("blocked");
    await app.key("s");
    await app.sleep(20);
  } finally {
    await app.dispose();
  }
});
