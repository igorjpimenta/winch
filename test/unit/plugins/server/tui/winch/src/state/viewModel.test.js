import { test } from "node:test";
import assert from "node:assert/strict";
import {
  landingSubTab,
  rowsForQueues,
  rowsForBacklog,
  rowsForDispatch,
  rowsForActivity,
  rowsForEvents,
  buildRows,
  visibleRows,
  selectedRow,
  reconcileNavSelection,
  selectionAfterRemoval,
  tabBadges,
  subTabCounts,
  subtabListFor,
  statusOptionsFor,
  actionDescriptors,
  findBacklogItem,
} from "../../../../../../../../plugins/server/tui/winch/src/state/viewModel.ts";
import { createNavState, setView, setSubTab, setBacklogEpic, setFilter, setStatusFilter, setBacklogCollapsed, selectKey } from "../../../../../../../../plugins/server/tui/winch/src/state/navigation.ts";

const now = 1_700_000_000_000;

function queueRow(over = {}) {
  return {
    id: "T-1", taskId: "T-1", title: "Task one", status: "ready", priority: 1,
    assigneeAgent: "builder", assigneeHarness: "codex", capabilities: ["code"], attemptCount: 0,
    storyId: "S-1", storyTitle: "Story", epicId: "E-1", epicTitle: "Epic",
    updatedAt: now, createdAt: now - 1000, artifacts: [], parents: [], ...over,
  };
}

function snapshot() {
  return {
    queues: {
      cursor: 10, readyTotal: 2, hitlTotal: 1,
      ready: [queueRow(), queueRow({ id: "T-2", title: "Second task", status: "ready", priority: 2 })],
      hitl: [queueRow({ id: "T-3", title: "Human review", status: "blocked", assigneeAgent: "human", assigneeHarness: "human_in_the_loop", gateType: "review", epicId: null, epicTitle: null, blockedAt: now - 5000, artifacts: [{ label: "diff", kind: "git" }], parents: [{ id: "S-9", title: "Parked story", status: "review" }] })],
    },
    backlog: {
      cursor: 10,
      epics: [{
        id: "E-1", kind: "epic", title: "Epic one", status: "active", priority: 1, assigneeAgent: null, assigneeHarness: null, capabilities: [],
        stories: [{
          id: "S-1", kind: "story", title: "Story one", status: "review", priority: 1, assigneeAgent: null, assigneeHarness: null, capabilities: [],
          tasks: [
            { id: "T-1", kind: "task", title: "Task one", status: "ready", priority: 1, assigneeAgent: "builder", assigneeHarness: "codex", capabilities: ["code"], attemptCount: 0, children: [] },
            { id: "T-9", kind: "task", title: "Done task", status: "done", priority: 2, assigneeAgent: null, assigneeHarness: null, capabilities: [], attemptCount: 1, children: [] },
          ],
        }],
      }],
    },
    dispatch: {
      cursor: 10,
      webhooks: [{ id: "W-1", topic: "dispatch", url: "http://127.0.0.1:9999/hook", harness: "codex", executorId: "ex-1", state: "suspect", timeoutMs: 5000, failureCount: 3, lastError: "timeout", bearerSet: true }],
      deliveries: [{ id: "D-1", status: "dead", admissionId: "A-1", attemptNo: 2, eventId: 9, consumerId: "codex:ex-1", attempts: 2, nextAt: now, lastStatus: 500, lastError: "boom", createdAt: now, updatedAt: now }],
      admissions: [{ id: "A-1", status: "offered", kind: "task.ready", itemId: "T-1", itemTitle: "Task one", harness: "codex", agentId: "builder", eventId: 9, offers: 1, attemptNo: 1, executorId: "ex-1", createdAt: now }],
      summary: {
        endpoints: { active: 1, suspect: 1, disabled: 0 },
        deliveries: { pending: 0, delivering: 0, delivered: 0, dead: 1, cancelled: 0 },
        admissions: { queued: 0, offered: 1, accepted: 0, active: 0, expired: 0, done: 0, cancelled: 0 },
      },
    },
    activity: {
      cursor: 10,
      liveAttempts: [
        { id: "AT-1", status: "running", itemId: "T-1", itemTitle: "Task one", attemptNo: 1, harness: "codex", agentId: "builder", expiresAt: now + 1000, heartbeatAt: now, leaseSeconds: 60, claimedAt: now },
        { id: "AT-2", status: "claimed", itemId: "T-2", itemTitle: "Second", attemptNo: 1, harness: "claude", agentId: "reviewer", expiresAt: now + 5000, heartbeatAt: now, leaseSeconds: 60, claimedAt: now },
      ],
      attempts: [
        { id: "AT-0", status: "done", itemId: "T-9", itemTitle: "Done task", attemptNo: 1, harness: "codex", agentId: "builder", claimedAt: now - 3000, endedAt: now - 1000, resultSummary: "ok" },
        { id: "AT-3", status: "failed", itemId: "T-4", itemTitle: "Fail task", attemptNo: 2, harness: "codex", agentId: "builder", claimedAt: now - 5000, endedAt: now - 4000, errorType: "timeout" },
      ],
      usage: [
        { id: 1, at: now, itemId: "T-9", itemKind: "task", harness: "codex", agentId: "builder", model: "m1", tokensIn: 100, tokensOut: 50, cacheRead: 10, costUsd: 0.01, toolCalls: 2, source: "result" },
      ],
      usageSummary: { calls: 1, tokensIn: 100, tokensOut: 50, cacheRead: 10, costUsd: 0.01, toolCalls: 2 },
    },
    eventsFeed: [
      { id: 9, kind: "task.ready", at: now, item: { id: "T-1", kind: "task", title: "Task one", status: "ready" }, fromStatus: "backlog", toStatus: "ready", actor: "agent", actorHarness: "codex", note: "moved" },
      { id: 10, kind: "task.blocked", at: now + 1, item: { id: "T-3", kind: "task", title: "Human review", status: "blocked" }, fromStatus: "ready", toStatus: "blocked", actor: "agent", note: "needs human" },
    ],
  };
}

test("landing chooses HITL when hitlTotal > 0 else Ready", () => {
  assert.equal(landingSubTab({ hitlTotal: 1, readyTotal: 0 }), "hitl");
  assert.equal(landingSubTab({ hitlTotal: 0, readyTotal: 5 }), "ready");
  assert.equal(landingSubTab({}), "ready");
});

test("queues rows support ready ranking, HITL fields, text and status filters", () => {
  const snaps = snapshot();
  const ready = rowsForQueues(snaps.queues, "ready");
  assert.deepEqual(ready.map((r) => [r.key, r.rank]), [["T-1", 1], ["T-2", 2]]);
  const hitl = rowsForQueues(snaps.queues, "hitl");
  assert.equal(hitl.length, 1);
  assert.equal(hitl[0].gateType, "review");
  assert.deepEqual(hitl[0].artifacts.map((a) => a.label), ["diff"]);
  assert.equal(hitl[0].parents[0].id, "S-9");
  const nav = setSubTab(createNavState(), "hitl");
  const built = buildRows("queues", "hitl", snaps, { filter: "human", statusFilter: "blocked" });
  assert.equal(built.rows.length, 1);
  const filteredOut = buildRows("queues", "hitl", snaps, { filter: "nope", statusFilter: "all" });
  assert.equal(filteredOut.rows.length, 0);
  const statusOut = buildRows("queues", "hitl", snaps, { filter: "", statusFilter: "blocked" });
  assert.equal(statusOut.rows.length, 1);
  const statusOutNone = buildRows("queues", "hitl", snaps, { filter: "", statusFilter: "review" });
  assert.equal(statusOutNone.rows.length, 0);
});

test("backlog tree flattens with fold, terminal visibility, epic/status/text filters", () => {
  const snaps = snapshot();
  const baseTab = { filter: "", statusFilter: "all", epicId: null, showTerminal: false, collapsed: [] };
  let rows = rowsForBacklog(snaps.backlog, baseTab);
  assert.deepEqual(rows.map((r) => [r.key, r.kind, r.depth]), [["E-1", "epic", 0], ["S-1", "story", 1], ["T-1", "task", 2]]);
  assert.equal(rows.find((r) => r.key === "S-1").hasChildren, true);
  assert.equal(rows.find((r) => r.key === "T-1").folded, false);

  rows = rowsForBacklog(snaps.backlog, { ...baseTab, showTerminal: true });
  assert.deepEqual(rows.map((r) => r.key), ["E-1", "S-1", "T-1", "T-9"]);

  rows = rowsForBacklog(snaps.backlog, { ...baseTab, collapsed: ["S-1"] });
  assert.deepEqual(rows.map((r) => r.key), ["E-1", "S-1"]);
  assert.equal(rows.find((r) => r.key === "S-1").folded, true);

  rows = rowsForBacklog(snaps.backlog, { ...baseTab, filter: "done", showTerminal: false });
  assert.ok(rows.some((r) => r.key === "T-9"), "text filter reveals matching terminal tasks");
  assert.ok(rows.some((r) => r.key === "S-1"));

  rows = rowsForBacklog(snaps.backlog, { ...baseTab, statusFilter: "review" });
  assert.deepEqual(rows.map((r) => r.key), ["E-1", "S-1"]);
  rows = rowsForBacklog(snaps.backlog, { ...baseTab, epicId: "E-missing" });
  assert.equal(rows.length, 0);

  const built = buildRows("backlog", "main", snaps, { ...baseTab, epicId: "E-1", showTerminal: true });
  assert.deepEqual(built.activeFilters.map((f) => f.field), ["epicId", "terminal"]);
});

test("dispatch rows map endpoints/deliveries/admissions and summary counts", () => {
  const snaps = snapshot();
  const endpoints = rowsForDispatch(snaps.dispatch, "endpoints");
  assert.equal(endpoints[0].topicId, "dispatch/W-1");
  assert.equal(endpoints[0].hostPath, "127.0.0.1:9999/hook");
  assert.equal(endpoints[0].bearerSet, true);
  const deliveries = rowsForDispatch(snaps.dispatch, "deliveries");
  assert.equal(deliveries[0].status, "dead");
  const admissions = rowsForDispatch(snaps.dispatch, "admissions");
  assert.equal(admissions[0].itemTitle, "Task one");
  assert.equal(subTabCounts("dispatch", snaps, createNavState()).endpoints, 2);
  assert.deepEqual(statusOptionsFor("dispatch", "deliveries").includes("dead"), true);
  const nav = setView(createNavState(), "dispatch");
  assert.equal(subtabListFor("dispatch", snaps, nav).length, 3);
});

test("activity rows: live sorted by lease expiry, attempts and usage detail fields", () => {
  const snaps = snapshot();
  const live = buildRows("activity", "live", snaps, { filter: "", statusFilter: "all" }).rows;
  assert.deepEqual(live.map((r) => r.key), ["AT-1", "AT-2"], "earliest expiry first");
  const attempts = buildRows("activity", "attempts", snaps, { filter: "failed", statusFilter: "failed" }).rows;
  assert.deepEqual(attempts.map((r) => r.key), ["AT-3"]);
  const usage = rowsForActivity(snaps.activity, "usage");
  assert.equal(usage[0].key, "1");
  assert.equal(usage[0].tokensIn, 100);
});

test("events rows filter by kind prefix, item, actor and free text", () => {
  const snaps = snapshot();
  const base = { kindFilter: "", itemFilter: "", actorFilter: "", filter: "" };
  assert.equal(rowsForEvents(snaps.eventsFeed, base).length, 2);
  assert.equal(rowsForEvents(snaps.eventsFeed, { ...base, kindFilter: "task.*" }).length, 2);
  assert.equal(rowsForEvents(snaps.eventsFeed, { ...base, kindFilter: "task.blocked" }).length, 1);
  assert.equal(rowsForEvents(snaps.eventsFeed, { ...base, itemFilter: "T-3" })[0].id, 10);
  assert.equal(rowsForEvents(snaps.eventsFeed, { ...base, actorFilter: "agent" }).length, 2);
  assert.equal(rowsForEvents(snaps.eventsFeed, { ...base, filter: "moved" })[0].id, 9);
  assert.equal(rowsForEvents(snaps.eventsFeed, { ...base, filter: "needs human" })[0].id, 10);
});

test("selection reconcile preserves key, picks default, and reports vanished", () => {
  const snaps = snapshot();
  let nav = createNavState({ landingSubTab: "ready" });
  let res = reconcileNavSelection(nav, snaps);
  assert.equal(res.key, "T-1");
  assert.equal(res.vanished, false);
  res = reconcileNavSelection(res.nav, snaps);
  assert.equal(res.key, "T-1");
  nav = selectKey(nav, "T-missing", 1);
  res = reconcileNavSelection(nav, snaps);
  assert.equal(res.vanished, true);
  assert.equal(res.vanishedKey, "T-missing");
  assert.equal(res.key, "T-2");
  assert.equal(res.index, 1);
  const evNav = setView(createNavState(), "events");
  const evRes = reconcileNavSelection(evNav, snaps);
  assert.equal(evRes.key, "10");
  const empty = createNavState();
  const out = reconcileNavSelection(empty, { ...snaps, queues: { ...snaps.queues, ready: [], hitlTotal: 1, hitl: snaps.queues.hitl } });
  assert.ok(out);
  assert.equal(selectionAfterRemoval([{ key: "a" }, { key: "b" }, { key: "c" }], "b"), "c");
  assert.equal(selectionAfterRemoval([{ key: "a" }, { key: "b" }], "b"), "a");
  assert.equal(selectionAfterRemoval([], "a"), null);
});

test("badges and subtab counts summarize ready/HITL, alerts, live attempts and unseen events", () => {
  const snaps = snapshot();
  const nav = createNavState();
  nav.events.unseen = true;
  const badges = tabBadges({ queues: snaps.queues, dispatch: snaps.dispatch, activity: snaps.activity, nav });
  assert.equal(badges.queues.text, "2+1");
  assert.equal(badges.dispatch.text, "!2");
  assert.equal(badges.activity.text, "2");
  assert.equal(badges.events.text, "●");
  assert.deepEqual(subTabCounts("queues", snaps, nav), { ready: 2, hitl: 1 });
  assert.deepEqual(subTabCounts("activity", snaps, nav), { live: 2, attempts: 2, usage: 1 });
});

test("action descriptors gate HITL resolve, resume, assign, capability-verb and webhook actions", () => {
  const snaps = snapshot();
  let nav = setSubTab(createNavState(), "hitl");
  let descs = actionDescriptors(nav, snaps);
  const byId = Object.fromEntries(descs.map((d) => [d.id, d]));
  assert.equal(byId["hitl-resolve"].available, true);
  assert.equal(byId["resume"].available, true);
  assert.equal(byId["assign"].available, true);
  assert.equal(byId["capability-verb"].available, true);
  assert.equal(byId["capability-verb"].key, "c");
  const nonHumanSnaps = { ...snaps, queues: { ...snaps.queues, hitl: [{ ...snaps.queues.hitl[0], assigneeAgent: "builder", assigneeHarness: "codex" }] } };
  descs = actionDescriptors(nav, nonHumanSnaps);
  assert.equal(descs.find((d) => d.id === "hitl-resolve").available, false);
  assert.match(descs.find((d) => d.id === "hitl-resolve").reason, /not human/);
  nav = setSubTab(nav, "ready");
  const progressSnaps = { ...snaps, queues: { ...snaps.queues, ready: [queueRow({ status: "in_progress" })] } };
  descs = actionDescriptors(nav, progressSnaps);
  assert.equal(descs.find((d) => d.id === "assign").available, false);
  assert.match(descs.find((d) => d.id === "assign").reason, /in_progress/);
  assert.equal(descs.find((d) => d.id === "resume").available, false);
  descs = actionDescriptors(nav, snaps);
  assert.equal(descs.find((d) => d.id === "capability-verb").available, true);
  assert.equal(descs.find((d) => d.id === "hitl-resolve").available, false);
  const dispNav = setView(createNavState(), "dispatch");
  descs = actionDescriptors(dispNav, snaps);
  assert.equal(descs.find((d) => d.id === "webhook-test").available, true);
  assert.equal(descs.find((d) => d.id === "webhook-revoke").available, true);
  assert.equal(descs.find((d) => d.id === "assign").available, false);
  assert.equal(descs.find((d) => d.id === "capability-verb").available, false);
  const delivNav = { ...dispNav, subTabs: { ...dispNav.subTabs, dispatch: "deliveries" } };
  descs = actionDescriptors(delivNav, snaps);
  assert.equal(descs.find((d) => d.id === "webhook-test").available, false);
});

test("backlog action descriptors enable resume only on a selected blocked task", () => {
  const snaps = snapshot();
  snaps.backlog.epics[0].stories[0].tasks.push({
    id: "T-31", kind: "task", title: "Release gate", status: "blocked", priority: 1,
    assigneeAgent: "builder", assigneeHarness: "codex", gateType: "release", capabilities: [], attemptCount: 1, children: [],
  });
  let nav = selectKey(setView(createNavState(), "backlog"), "T-31", 0);
  let byId = Object.fromEntries(actionDescriptors(nav, snaps).map((d) => [d.id, d]));
  assert.equal(byId.resume.available, true);
  assert.equal(byId.resume.target.id, "T-31");
  assert.equal(byId["hitl-resolve"].available, false);
  assert.equal(byId.assign.available, false);
  assert.equal(byId["capability-verb"].available, false);
  nav = selectKey(setView(createNavState(), "backlog"), "T-1", 0);
  byId = Object.fromEntries(actionDescriptors(nav, snaps).map((d) => [d.id, d]));
  assert.equal(byId.resume.available, false);
  assert.match(byId.resume.reason, /not blocked/);
  nav = selectKey(setView(createNavState(), "backlog"), "S-1", 0);
  byId = Object.fromEntries(actionDescriptors(nav, snaps).map((d) => [d.id, d]));
  assert.equal(byId.resume.available, false);
  assert.match(byId.resume.reason, /blocked task/);
});

test("findBacklogItem locates nested items and returns ancestors", () => {
  const snaps = snapshot();
  const found = findBacklogItem(snaps.backlog, "T-1");
  assert.equal(found.item.id, "T-1");
  assert.equal(found.depth, 2);
  assert.deepEqual(found.ancestors.map((a) => a.id), ["E-1", "S-1"]);
  assert.equal(findBacklogItem(snaps.backlog, "nope"), null);
});
