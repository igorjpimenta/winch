import type { HistorySnapshot } from "./history.ts";

export const VIEWS = [
  { id: "queues", key: "1", label: "Queues" },
  { id: "backlog", key: "2", label: "Backlog" },
  { id: "dispatch", key: "3", label: "Dispatch" },
  { id: "activity", key: "4", label: "Activity" },
  { id: "events", key: "5", label: "Events" },
];

export const SUBTABS = {
  queues: [
    { id: "ready", label: "Ready" },
    { id: "hitl", label: "HITL" },
  ],
  backlog: [],
  dispatch: [
    { id: "endpoints", label: "Endpoints" },
    { id: "deliveries", label: "Deliveries" },
    { id: "admissions", label: "Admissions" },
  ],
  activity: [
    { id: "live", label: "Live" },
    { id: "attempts", label: "Attempts" },
    { id: "usage", label: "Usage" },
  ],
  events: [],
};

export const STATUS_FILTERS = {
  queues: { ready: ["all", "ready", "backlog"], hitl: ["all", "blocked", "ready", "review", "in_progress"] },
  backlog: ["all", "active", "ready", "in_progress", "blocked", "review", "done", "cancelled"],
  dispatch: {
    endpoints: ["all", "active", "suspect", "disabled"],
    deliveries: ["all", "pending", "delivering", "delivered", "dead", "cancelled"],
    admissions: ["all", "queued", "offered", "accepted", "active", "expired", "done", "cancelled"],
  },
  activity: {
    live: ["all", "claimed", "running", "gated"],
    attempts: ["all", "claimed", "running", "gated", "done", "failed", "released", "cancelled"],
    usage: ["all"],
  },
};

export function blankTabState() {
  return {
    selectionKey: null,
    selectionIndex: 0,
    filter: "",
    statusFilter: "all",
    scroll: 0,
  };
}

export function createNavState({ landingSubTab = "ready" } = {}) {
  return {
    view: "queues",
    subTabs: {
      queues: landingSubTab === "hitl" ? "hitl" : "ready",
      dispatch: "endpoints",
      activity: "live",
    },
    focus: "list",
    overlay: false,
    tabState: {
      queues: { ready: blankTabState(), hitl: blankTabState() },
      backlog: {
        main: {
          ...blankTabState(),
          epicId: null,
          showTerminal: false,
          collapsed: [],
        },
      },
      dispatch: {
        endpoints: blankTabState(),
        deliveries: blankTabState(),
        admissions: blankTabState(),
      },
      activity: {
        live: blankTabState(),
        attempts: blankTabState(),
        usage: blankTabState(),
      },
      events: {
        main: {
          ...blankTabState(),
          kindFilter: "",
          itemFilter: "",
          actorFilter: "",
        },
      },
    },
    events: {
      paused: false,
      follow: true,
      buffered: [],
      unseen: false,
    },
    recents: [],
  };
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}

export function currentSubTab(nav) {
  return nav.subTabs[nav.view] ?? null;
}

export function currentTabKey(nav, view = nav.view) {
  return nav.subTabs[view] ?? "main";
}

export function tabStateFor(nav, view = nav.view, subTab = currentTabKey(nav, view)) {
  return nav.tabState[view][subTab];
}

export function setView(nav, view) {
  if (!VIEWS.some((v) => v.id === view)) return nav;
  const next = clone(nav);
  next.view = view;
  next.focus = "list";
  next.overlay = false;
  if (view === "events") next.events.unseen = false;
  return next;
}

export function setSubTab(nav, subTab) {
  const tabs = SUBTABS[nav.view] ?? [];
  if (!tabs.some((t) => t.id === subTab)) return nav;
  const next = clone(nav);
  next.subTabs[nav.view] = subTab;
  next.focus = "list";
  next.overlay = false;
  return next;
}

export function cycleSubTab(nav, direction) {
  const tabs = SUBTABS[nav.view] ?? [];
  if (!tabs.length) return nav;
  const current = nav.subTabs[nav.view] ?? tabs[0].id;
  const idx = tabs.findIndex((t) => t.id === current);
  const nextIdx = (idx + (direction >= 0 ? 1 : -1) + tabs.length) % tabs.length;
  return setSubTab(nav, tabs[nextIdx].id);
}

export function updateTabState(nav, updater, view = nav.view, subTab = currentTabKey(nav, view)) {
  const next = clone(nav);
  const current = next.tabState[view][subTab] ?? blankTabState();
  next.tabState[view][subTab] = updater(current);
  return next;
}

export function selectKey(nav, key, index = 0, view = nav.view, subTab = currentTabKey(nav, view)) {
  return updateTabState(nav, (tab) => ({
    ...tab,
    selectionKey: key ?? null,
    selectionIndex: Math.max(0, index ?? 0),
  }), view, subTab);
}

export function setFilter(nav, filter) {
  return updateTabState(nav, (tab) => ({ ...tab, filter: String(filter ?? ""), scroll: 0 }));
}

export function setTabFilter(nav, field, value) {
  return updateTabState(nav, (tab) => ({ ...tab, [field]: String(value ?? ""), scroll: 0 }));
}

export function setStatusFilter(nav, status) {
  return updateTabState(nav, (tab) => ({ ...tab, statusFilter: status ?? "all", scroll: 0 }));
}

export function cycleStatusFilter(nav, options) {
  const tab = tabStateFor(nav);
  const list = options ?? [];
  if (!list.length) return nav;
  const idx = list.indexOf(tab.statusFilter);
  const next = list[(idx + 1) % list.length];
  return setStatusFilter(nav, next);
}

export function clearFilters(nav) {
  return updateTabState(nav, (tab) => {
    const next = { ...tab, filter: "", statusFilter: "all", scroll: 0 };
    if (nav.view === "backlog") {
      next.epicId = null;
      next.showTerminal = false;
      next.collapsed = [];
    }
    if (nav.view === "events") {
      next.kindFilter = "";
      next.itemFilter = "";
      next.actorFilter = "";
    }
    return next;
  });
}

export function setScroll(nav, scroll) {
  return updateTabState(nav, (tab) => ({ ...tab, scroll: Math.max(0, Number(scroll) || 0) }));
}

export function setFocus(nav, focus) {
  const next = clone(nav);
  next.focus = focus === "detail" ? "detail" : "list";
  next.overlay = false;
  return next;
}

export function setOverlay(nav, open) {
  const next = clone(nav);
  next.overlay = Boolean(open);
  if (next.overlay) next.focus = "list";
  return next;
}

export function setBacklogEpic(nav, epicId) {
  return updateTabState(nav, (tab) => ({ ...tab, epicId: epicId ?? null, scroll: 0 }), "backlog", "main");
}

export function setBacklogTerminal(nav, show) {
  return updateTabState(nav, (tab) => ({ ...tab, showTerminal: Boolean(show), scroll: 0 }), "backlog", "main");
}

export function toggleBacklogTerminal(nav) {
  const tab = tabStateFor(nav, "backlog", "main");
  return setBacklogTerminal(nav, !tab.showTerminal);
}

export function setBacklogCollapsed(nav, collapsed) {
  return updateTabState(nav, (tab) => ({ ...tab, collapsed: Array.from(new Set(collapsed)) }), "backlog", "main");
}

export function toggleBacklogFold(nav, id) {
  return updateTabState(nav, (tab) => {
    const set = new Set(tab.collapsed);
    if (set.has(id)) set.delete(id);
    else set.add(id);
    return { ...tab, collapsed: Array.from(set) };
  }, "backlog", "main");
}

export function revealBacklogItem(nav, item) {
  const ids = [item?.epicId, item?.storyId, item?.parentId, item?.id].filter(Boolean);
  return updateTabState(nav, (tab) => {
    const collapsed = new Set(tab.collapsed);
    for (const id of ids) collapsed.delete(id);
    if (item?.parentId) collapsed.delete(item.parentId);
    return {
      ...tab,
      filter: "",
      statusFilter: "all",
      epicId: null,
      showTerminal: tab.showTerminal || Boolean(item?.terminal) || ["done", "cancelled"].includes(item?.status),
      collapsed: Array.from(collapsed),
      selectionKey: item?.id ?? tab.selectionKey,
      scroll: 0,
    };
  }, "backlog", "main");
}

export function setEventsPaused(nav, paused) {
  const next = clone(nav);
  next.events.paused = Boolean(paused);
  return next;
}

export function setEventsFollow(nav, follow) {
  const next = clone(nav);
  next.events.follow = Boolean(follow);
  return next;
}

export function setEventsUnseen(nav, unseen) {
  const next = clone(nav);
  next.events.unseen = Boolean(unseen);
  return next;
}

export function bufferEvent(nav, envelope) {
  const next = clone(nav);
  next.events.buffered.push(envelope);
  return next;
}

export function clearBufferedEvents(nav, appliedIds = null) {
  const next = clone(nav);
  if (appliedIds) {
    const ids = new Set(appliedIds);
    next.events.buffered = next.events.buffered.filter((e) => !ids.has(e?.id));
  } else {
    next.events.buffered = [];
  }
  return next;
}

export function pushRecent(nav, item) {
  if (!item?.id) return nav;
  const next = clone(nav);
  const entry = { id: item.id, kind: item.kind ?? null, title: item.title ?? "", status: item.status ?? null };
  next.recents = [entry, ...next.recents.filter((r) => r.id !== entry.id)].slice(0, 10);
  return next;
}

export function snapshotOf(nav): HistorySnapshot {
  const view = nav.view;
  const subTab = currentSubTab(nav);
  const tab = tabStateFor(nav);
  const filters: Record<string, unknown> = {
    filter: tab.filter,
    statusFilter: tab.statusFilter,
  };
  if (view === "backlog") {
    filters.epicId = tab.epicId ?? null;
    filters.showTerminal = Boolean(tab.showTerminal);
    filters.collapsed = Array.from(tab.collapsed ?? []);
  }
  if (view === "events") {
    filters.kindFilter = tab.kindFilter ?? "";
    filters.itemFilter = tab.itemFilter ?? "";
    filters.actorFilter = tab.actorFilter ?? "";
  }
  return {
    view,
    subTab,
    selectionKey: tab.selectionKey ?? null,
    selectionIndex: tab.selectionIndex ?? 0,
    filters,
    scroll: tab.scroll ?? 0,
  };
}

export function applySnapshot(nav, snapshot: HistorySnapshot) {
  let next = clone(nav);
  if (VIEWS.some((v) => v.id === snapshot.view)) next.view = snapshot.view;
  if (snapshot.subTab && (SUBTABS[next.view] ?? []).some((t) => t.id === snapshot.subTab)) {
    next.subTabs[next.view] = snapshot.subTab;
  }
  const key = currentTabKey(next);
  const filters = (snapshot.filters ?? {}) as Record<string, any>;
  const base = blankTabState();
  const restored: any = {
    ...base,
    selectionKey: snapshot.selectionKey ?? null,
    selectionIndex: snapshot.selectionIndex ?? 0,
    filter: String(filters.filter ?? ""),
    statusFilter: String(filters.statusFilter ?? "all"),
    scroll: Number(snapshot.scroll ?? 0),
  };
  if (next.view === "backlog") {
    restored.epicId = filters.epicId ?? null;
    restored.showTerminal = Boolean(filters.showTerminal);
    restored.collapsed = Array.isArray(filters.collapsed) ? filters.collapsed.slice() : [];
  }
  if (next.view === "events") {
    restored.kindFilter = String(filters.kindFilter ?? "");
    restored.itemFilter = String(filters.itemFilter ?? "");
    restored.actorFilter = String(filters.actorFilter ?? "");
  }
  next.tabState[next.view][key] = restored;
  next.focus = "list";
  next.overlay = false;
  return next;
}
