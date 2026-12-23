import { test } from "node:test";
import assert from "node:assert/strict";
import { buildPaletteEntries, filterPaletteEntries, flattenPaletteGroups, createItemSearch, describeSnapshot } from "../src/palette.ts";
import { createNavState, setView, setSubTab, selectKey } from "../src/navigation.ts";

const snaps = {
  queues: { cursor: 1, readyTotal: 2, hitlTotal: 1, ready: [{ id: "T-1", title: "Ready", status: "ready", priority: 1, assigneeAgent: "b", assigneeHarness: "codex", capabilities: [], artifacts: [], parents: [] }], hitl: [{ id: "T-3", title: "Review", status: "blocked", priority: 1, assigneeAgent: "human", assigneeHarness: "human_in_the_loop", capabilities: [], artifacts: [], parents: [] }] },
  dispatch: { cursor: 1, webhooks: [], deliveries: [], admissions: [], summary: { endpoints: { active: 1, suspect: 1, disabled: 0 }, deliveries: { dead: 1, pending: 0, delivering: 0, delivered: 0, cancelled: 0 }, admissions: {} } },
  activity: { cursor: 1, liveAttempts: [{ id: "AT-1" }], attempts: [], usage: [] },
  backlog: { cursor: 1, epics: [] },
  eventsFeed: [],
};

test("palette entries group Go to, Act, Do and Recent; disabled actions retain reason", () => {
  let nav = setSubTab(createNavState(), "hitl");
  nav = selectKey(nav, "T-3", 0);
  nav = pushRecents(nav);
  const entries = buildPaletteEntries({ nav, snapshots: snaps, searchItems: [{ id: "T-9", kind: "task", title: "Found task", status: "done", terminal: true }], historyBack: { view: "queues", subTab: "ready" }, historyForward: null });
  const groups = new Set(entries.map((e) => e.group));
  for (const g of ["Go to", "Act", "Do", "Recent"]) assert.ok(groups.has(g), `missing group ${g}`);
  assert.ok(entries.some((e) => e.id === "view:queues" && e.shortcut === "1"));
  assert.ok(entries.some((e) => e.id === "subtab:dispatch:deliveries"));
  assert.ok(entries.some((e) => e.id === "item:T-9" && /terminal/.test(e.subtitle)));
  const resolve = entries.find((e) => e.id === "action:hitl-resolve");
  assert.equal(resolve.disabled, false);
  const capability = entries.find((e) => e.id === "action:capability-verb");
  assert.equal(capability.disabled, false);
  const revoke = entries.find((e) => e.id === "action:webhook-revoke");
  assert.equal(revoke.disabled, true);
  assert.match(revoke.reason, /endpoint/);
  assert.ok(entries.some((e) => e.id === "do:back" && /Queues › Ready/.test(e.title)));
  assert.ok(entries.some((e) => e.id === "recent:I-1"));
  assert.equal(describeSnapshot({ view: "activity", subTab: "live" }), "Activity › Live");
  assert.equal(describeSnapshot(null), "—");
});

function pushRecents(nav) {
  return { ...nav, recents: [{ id: "I-1", kind: "task", title: "Recent item", status: "ready" }] };
}

test("palette filtering orders groups and prioritizes title matches; disabled flags survive", () => {
  let nav = setSubTab(createNavState(), "hitl");
  nav = selectKey(nav, "T-3", 0);
  const entries = buildPaletteEntries({ nav, snapshots: snaps });
  const res = filterPaletteEntries(entries, "revoke");
  assert.ok(res.groups.length >= 1);
  assert.equal(res.groups[0].title, "Act");
  const revoke = res.groups[0].entries.find((e) => e.id === "action:webhook-revoke");
  assert.equal(revoke.disabled, true);
  const all = filterPaletteEntries(entries, "");
  assert.deepEqual(all.groups.map((g) => g.title).filter((t, i, a) => a.indexOf(t) === i), all.groups.map((g) => g.title));
  const flat = flattenPaletteGroups(all.groups);
  assert.equal(flat.length, entries.length);
  assert.ok(flat.every((e) => e.group));
  assert.equal(filterPaletteEntries(entries, "no-such-entry-zzz").count, 0);
});

test("createItemSearch debounces, sends q/limit, aborts stale requests and ignores out-of-order results", async () => {
  const scheduled = [];
  const cancelled = [];
  const calls = [];
  const resolvers = [];
  const states = [];
  const search = createItemSearch({
    debounceMs: 150,
    limit: 20,
    searchFn: (q, limit, opts) => {
      calls.push({ q, limit, signal: opts.signal });
      return new Promise((resolve, reject) => {
        opts.signal.addEventListener("abort", () => {
          const err = new Error("aborted");
          err.name = "AbortError";
          reject(err);
        });
        resolvers.push({ resolve, reject });
      });
    },
    schedule: (fn, ms) => {
      const h = { fn, ms };
      scheduled.push(h);
      return h;
    },
    cancel: (h) => cancelled.push(h),
    onState: (s) => states.push(s),
  });
  const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

  search.update("   ");
  assert.equal(search.state().loading, false);
  assert.equal(scheduled.length, 0);

  search.update("ta");
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].ms, 150);
  assert.equal(search.state().loading, true);
  assert.equal(search.state().query, "ta");
  // debounce: second update cancels first timer before it fires
  search.update("task");
  assert.equal(cancelled.length, 1);
  assert.equal(scheduled.length, 2);
  // fire second timer
  void scheduled[1].fn();
  await flush();
  assert.equal(calls.length, 1);
  assert.deepEqual([calls[0].q, calls[0].limit], ["task", 20]);
  await flush();

  // new query aborts in-flight stale request and starts fresh
  search.update("tasks");
  assert.equal(calls[0].signal.aborted, true);
  assert.equal(scheduled.length, 3);
  void scheduled[2].fn();
  await flush();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].q, "tasks");
  // resolve stale result -> ignored
  resolvers[0].resolve({ items: [{ id: "OLD" }] });
  await flush();
  assert.equal(search.state().items.length, 0);
  // resolve newest -> emitted
  resolvers[1].resolve({ items: [{ id: "NEW", title: "New" }] });
  await flush();
  assert.equal(search.state().loading, false);
  assert.equal(search.state().items[0].id, "NEW");
  assert.equal(search.state().error, null);
  // empty query clears items and stops loading
  search.update("");
  assert.equal(search.state().items.length, 0);
  assert.equal(search.state().loading, false);
  // cancel aborts in-flight
  search.update("abc");
  void scheduled[scheduled.length - 1].fn();
  await flush();
  const acCall = calls[calls.length - 1];
  search.cancel();
  assert.equal(acCall.signal.aborted, true);
  assert.equal(search.state().loading, false);
  // over-100-char query not sent
  const before = calls.length;
  search.update("x".repeat(101));
  assert.equal(calls.length, before);
  assert.equal(search.state().loading, false);
});

test("createItemSearch surfaces non-abort errors and clears on next query", async () => {
  const scheduled = [];
  const q = [];
  const search = createItemSearch({
    searchFn: (query, limit, opts) => new Promise((resolve, reject) => q.push({ resolve, reject, signal: opts.signal })),
    schedule: (fn) => { scheduled.push(fn); return scheduled.length; },
    cancel: () => {},
    onState: () => {},
  });
  search.update("abc");
  void scheduled[0]();
  await Promise.resolve();
  q[0].reject(new Error("server exploded"));
  await Promise.resolve();
  await Promise.resolve();
  assert.match(search.state().error.message, /server exploded/);
  assert.equal(search.state().items.length, 0);
  search.update("abcd");
  assert.equal(search.state().error, null);
});
