import { test } from "node:test";
import assert from "node:assert/strict";
import { createNavState, setView, setSubTab, cycleSubTab, setFilter, setStatusFilter, clearFilters, setBacklogEpic, setBacklogTerminal, toggleBacklogFold, revealBacklogItem, setEventsPaused, bufferEvent, clearBufferedEvents, pushRecent, snapshotOf, applySnapshot, selectKey, tabStateFor, setEventsUnseen } from "../../../../../../../../plugins/server/tui/winch/src/state/navigation.ts";

test("nav state remembers subtab and per-subtab selection/filter/scroll", () => {
  let nav = createNavState();
  assert.equal(nav.view, "queues");
  assert.equal(nav.subTabs.queues, "ready");
  nav = selectKey(nav, "T-1", 0);
  nav = setFilter(nav, "urgent");
  nav = setSubTab(nav, "hitl");
  nav = selectKey(nav, "T-9", 2);
  nav = setView(nav, "dispatch");
  nav = cycleSubTab(nav, 1);
  assert.equal(nav.subTabs.dispatch, "deliveries");
  nav = setView(nav, "queues");
  assert.equal(nav.subTabs.queues, "hitl");
  assert.equal(tabStateFor(nav).selectionKey, "T-9");
  nav = setSubTab(nav, "ready");
  assert.equal(tabStateFor(nav).selectionKey, "T-1");
  assert.equal(tabStateFor(nav).filter, "urgent");
});

test("clearFilters resets view-specific filters while preserving selection", () => {
  let nav = createNavState();
  nav = selectKey(nav, "T-1", 0);
  nav = setFilter(nav, "abc");
  nav = setStatusFilter(nav, "ready");
  nav = clearFilters(nav);
  let tab = tabStateFor(nav);
  assert.equal(tab.filter, "");
  assert.equal(tab.statusFilter, "all");
  assert.equal(tab.selectionKey, "T-1");

  let b = setView(createNavState(), "backlog");
  b = setBacklogEpic(b, "E-1");
  b = setBacklogTerminal(b, true);
  b = toggleBacklogFold(b, "E-1");
  b = clearFilters(b);
  const btab = tabStateFor(b, "backlog", "main");
  assert.equal(btab.epicId, null);
  assert.equal(btab.showTerminal, false);
  assert.deepEqual(btab.collapsed, []);
});

test("revealBacklogItem expands ancestors, clears filters, enables terminal and selects item", () => {
  let nav = setView(createNavState(), "backlog");
  nav = setBacklogEpic(nav, "E-1");
  nav = setFilter(nav, "zzz");
  nav = setBacklogTerminal(nav, false);
  nav = toggleBacklogFold(nav, "E-1");
  nav = toggleBacklogFold(nav, "S-1");
  nav = revealBacklogItem(nav, { id: "T-3", epicId: "E-1", storyId: "S-1", parentId: "S-1", terminal: true });
  const tab = tabStateFor(nav, "backlog", "main");
  assert.equal(tab.epicId, null);
  assert.equal(tab.filter, "");
  assert.equal(tab.statusFilter, "all");
  assert.equal(tab.showTerminal, true);
  assert.deepEqual(tab.collapsed, []);
  assert.equal(tab.selectionKey, "T-3");
});

test("events pause/buffer helpers keep buffered ids and cap recents at 10 unique", () => {
  let nav = setView(createNavState(), "events");
  nav = setEventsPaused(nav, true);
  nav = bufferEvent(nav, { id: 2 });
  nav = bufferEvent(nav, { id: 3 });
  assert.deepEqual(nav.events.buffered.map((e) => e.id), [2, 3]);
  nav = clearBufferedEvents(nav, [2]);
  assert.deepEqual(nav.events.buffered.map((e) => e.id), [3]);
  nav = setEventsUnseen(nav, true);
  assert.equal(nav.events.unseen, true);
  nav = setView(nav, "queues");
  assert.equal(nav.events.unseen, true);
  nav = setView(nav, "events");
  assert.equal(nav.events.unseen, false);
  for (let i = 0; i < 12; i++) nav = pushRecent(nav, { id: `I-${i}`, kind: "task", title: `Item ${i}` });
  assert.equal(nav.recents.length, 10);
  nav = pushRecent(nav, { id: "I-5", kind: "task", title: "Updated" });
  assert.equal(nav.recents.length, 10);
  assert.equal(nav.recents[0].title, "Updated");
});

test("snapshotOf/applySnapshot round-trips view, subtab, selection, filters and scroll", () => {
  let nav = createNavState({ landingSubTab: "hitl" });
  nav = setView(nav, "backlog");
  nav = setBacklogEpic(nav, "E-2");
  nav = setBacklogTerminal(nav, true);
  nav = toggleBacklogFold(nav, "S-2");
  nav = setFilter(nav, "needle");
  nav = selectKey(nav, "T-2", 4);
  nav = { ...nav, tabState: { ...nav.tabState, backlog: { main: { ...nav.tabState.backlog.main, scroll: 7 } } } };
  const snap = snapshotOf(nav);
  let other = createNavState();
  other = setSubTab(other, "hitl");
  let restored = applySnapshot(other, snap);
  assert.equal(restored.view, "backlog");
  const tab = tabStateFor(restored, "backlog", "main");
  assert.equal(tab.epicId, "E-2");
  assert.equal(tab.showTerminal, true);
  assert.deepEqual(tab.collapsed, ["S-2"]);
  assert.equal(tab.filter, "needle");
  assert.equal(tab.selectionKey, "T-2");
  assert.equal(tab.scroll, 7);
  assert.equal(restored.focus, "list");
  assert.equal(restored.overlay, false);

  let ev = setView(createNavState(), "events");
  ev = { ...ev, tabState: { ...ev.tabState, events: { main: { ...ev.tabState.events.main, kindFilter: "task.*", itemFilter: "ITM-1", actorFilter: "op", filter: "done" } } } };
  const evSnap = snapshotOf(ev);
  const restoredEv = applySnapshot(createNavState(), evSnap);
  const etab = tabStateFor(restoredEv, "events", "main");
  assert.equal(etab.kindFilter, "task.*");
  assert.equal(etab.itemFilter, "ITM-1");
  assert.equal(etab.actorFilter, "op");
  assert.equal(etab.filter, "done");
});
