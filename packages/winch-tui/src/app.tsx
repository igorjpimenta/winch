import { For, Show, Switch, Match, createSignal, createEffect, createMemo, onCleanup, onMount } from "solid-js";
import { TextAttributes } from "@opentui/core";
import { useKeyboard, useRenderer, useTerminalDimensions } from "@opentui/solid";
import { createApiClient } from "./api.ts";
import { createOperatorStream } from "./stream.ts";
import { createHistory } from "./history.ts";
import {
  VIEWS,
  clearFilters,
  createNavState,
  currentSubTab,
  cycleStatusFilter,
  cycleSubTab,
  selectKey,
  setBacklogEpic,
  setEventsFollow,
  setEventsPaused,
  setEventsUnseen,
  setFocus,
  setOverlay,
  setSubTab,
  setView,
  setFilter,
  setTabFilter,
  tabStateFor,
  toggleBacklogFold,
  toggleBacklogTerminal,
  revealBacklogItem,
  pushRecent,
  bufferEvent,
  clearBufferedEvents,
  snapshotOf,
  applySnapshot,
} from "./navigation.ts";
import {
  actionDescriptors,
  buildRows,
  findBacklogItem,
  landingSubTab,
  reconcileNavSelection,
  selectedRow,
  selectionAfterRemoval,
  statusOptionsFor,
  tabBadges,
  visibleRows,
} from "./viewModel.ts";
import { mergeEventRows, resumeEvents, feedSinceForWindow } from "./eventsFeed.ts";
import { startupErrorView, describeStartupError, minSnapshotCursor } from "./startup.ts";
import {
  actionBusyKey,
  actionRefreshScopes,
  buildAssignBody,
  buildHitlResolveBody,
  buildMergeBody,
  buildReleaseBody,
  buildResumeBody,
  buildWebhookRevokeBody,
  buildWebhookTestBody,
  describeActionResult,
  validateAssignForm,
  validateMergeForm,
  validateReleaseForm,
} from "./actions.ts";
import {
  ActionModal,
  formatActionError,
  makeAssignDialog,
  makeHitlResolveDialog,
  makeMergeApplyConfirm,
  makeMergeApplyResult,
  makeMergeDialog,
  makeMergePreviewResult,
  makeReleaseDialog,
  makeReleaseResult,
  makeResumeDialog,
  makeWebhookRevokeDialog,
  makeWebhookTestDialog,
  makeWebhookTestResult,
} from "./actions.tsx";
import {
  buildPaletteEntries,
  createItemSearch,
  filterPaletteEntries,
  flattenPaletteGroups,
  describeSnapshot,
} from "./palette.ts";
import { keymap, normalizeKey } from "./keymap.ts";
import { createToastQueue } from "./toasts.ts";
import { theme } from "./theme.ts";
import { Header } from "./nav/Header.tsx";
import { TopTabs } from "./nav/TopTabs.tsx";
import { Footer } from "./nav/Footer.tsx";
import { CommandPalette } from "./nav/CommandPalette.tsx";
import { QueuesView } from "./views/Queues.tsx";
import { BacklogView } from "./views/Backlog.tsx";
import { DispatchView } from "./views/Dispatch.tsx";
import { ActivityView } from "./views/Activity.tsx";
import { EventsView } from "./views/Events.tsx";
import { ToastHost } from "./ui/Toasts.tsx";
import { DialogFrame, DialogFooterHints } from "./ui/Dialog.tsx";
import { DialogHelp } from "./ui/DialogHelp.tsx";
import { DialogPrompt } from "./ui/DialogPrompt.tsx";
import { EventDetailDialog, eventDetailLinks } from "./ui/EventDetailDialog.tsx";
import { nextFieldIndex } from "./ui/form.ts";

const SCOPES = ["queues", "backlog", "dispatch", "activity", "events"];
const VIEW_SCOPE = { queues: "queues", backlog: "backlog", dispatch: "dispatch", activity: "activity", events: "events" };

function shortError(err: any) {
  if (!err) return null;
  const status = err.status ? `HTTP ${err.status} ` : "";
  const code = err.code ? `${err.code}: ` : "";
  return `${status}${code}${err.message ?? String(err)}`;
}

function ChoiceDialog(props: {
  title: string;
  subtitle?: string;
  entries: Array<{ id: string | null; label: string; subtitle?: string }>;
  selectedIndex: number;
  onSelect: (entry: any, index: number) => void;
}) {
  const dimensions = useTerminalDimensions();
  const height = () => Math.max(5, Math.min(16, dimensions().height - 14));
  let scrollRef: any;
  createEffect(() => {
    const idx = props.selectedIndex;
    if (!scrollRef) return;
    queueMicrotask(() => {
      try { scrollRef?.scrollChildIntoView(`choice-opt-${idx}`, { align: "nearest" }); } catch { /* layout pending */ }
    });
  });
  return (
    <DialogFrame
      title={props.title}
      subtitle={props.subtitle}
      size="medium"
      footer={
        <DialogFooterHints
          hints={[
            { key: "↑↓", label: "move" },
            { key: "Enter", label: "choose" },
            { key: "Esc", label: "cancel" },
          ]}
        />
      }
    >
      <scrollbox ref={(el: any) => { scrollRef = el; }} height={height()} scrollY={true} scrollX={false}>
        <For each={props.entries}>
          {(entry, idx) => {
            const selected = () => idx() === props.selectedIndex;
            return (
              <box
                id={`choice-opt-${idx()}`}
                flexDirection="row"
                width="100%"
                gap={1}
                backgroundColor={selected() ? theme.selection : undefined}
                onMouseUp={() => props.onSelect(entry, idx())}
              >
                <text fg={selected() ? theme.accent : theme.dim}>{selected() ? "▌" : " "}</text>
                <box flexDirection="column" flexGrow={1}>
                  <text fg={theme.text} attributes={selected() ? TextAttributes.BOLD : undefined}>{entry.label}</text>
                  <Show when={entry.subtitle}>
                    <text fg={theme.muted}>{entry.subtitle}</text>
                  </Show>
                </box>
              </box>
            );
          }}
        </For>
      </scrollbox>
    </DialogFrame>
  );
}

export function App(props: any) {
  const dimensions = useTerminalDimensions();
  const renderer = useRenderer();
  const width = () => dimensions().width ?? renderer.width ?? 100;

  const [cfg, setCfg] = createSignal(props.config);
  let apiClient = props.api ?? createApiClient(props.config);
  const getApi = () => apiClient;

  const [bootState, setBootState] = createSignal("loading");
  const [bootError, setBootError] = createSignal<any>(null);
  const [snapshots, setSnapshots] = createSignal<any>({
    queues: null,
    backlog: null,
    dispatch: null,
    activity: null,
    eventsFeed: null,
  });
  const [nav, setNav] = createSignal<any>(createNavState());
  const [streamState, setStreamState] = createSignal<any>({
    status: "connecting",
    cursor: 0,
    serverCursor: 0,
    lastActivityAt: 0,
    lastError: null,
  });
  const [loading, setLoading] = createSignal<any>({ queues: false, backlog: false, dispatch: false, activity: false, events: false });
  const [errors, setErrors] = createSignal<any>({});
  const [modals, setModals] = createSignal<any[]>([]);
  const [busy, setBusy] = createSignal<any>({});
  const [banner, setBanner] = createSignal<any>(null);
  const [now, setNow] = createSignal(Date.now());
  const [toastSnap, setToastSnap] = createSignal<any>({ visible: [], pending: [] });

  const toasts = createToastQueue({ now: () => Date.now(), maxVisible: 3 });
  const syncToasts = () => setToastSnap(toasts.snapshot());

  function pushToast(kind: any, message: string, opts: any = {}) {
    if (!message) return;
    toasts.push({ kind, message, title: opts.title, durationMs: opts.durationMs, signature: opts.signature });
    syncToasts();
  }

  let modalSeq = 0;
  let history: any = null;
  let historyInited = false;
  let stream: any = null;
  let streamEverConnected = false;
  let degradedNotified = false;
  let bootInFlight = false;
  let finished = false;
  let refetchTimer: any = null;
  const pendingScopes = new Set<string>();
  let activePaletteModalId: number | null = null;
  let paletteSearch: any = null;

  const topModal = () => {
    const list = modals();
    return list.length ? list[list.length - 1] : null;
  };
  const wide = () => width() >= 100;

  const currentViewLabel = () => VIEWS.find((v) => v.id === nav().view)?.label ?? nav().view;
  const currentTabState = () => tabStateFor(nav());
  const build = createMemo(() => {
    const n = nav();
    const snaps = snapshots();
    const view = n.view;
    const subTab = view === "backlog" || view === "events" ? "main" : currentSubTab(n) ?? "main";
    return buildRows(view, subTab, snaps, tabStateFor(n));
  });
  const rows = () => build().rows ?? [];
  const activeFilters = () => build().activeFilters ?? [];
  const selected = () => selectedRow(nav(), snapshots());
  const tabBadgeMap = createMemo(() =>
    tabBadges({ queues: snapshots().queues, dispatch: snapshots().dispatch, activity: snapshots().activity, nav: nav() })
  );

  function cleanup() {
    if (finished) return;
    finished = true;
    if (refetchTimer !== null) {
      clearTimeout(refetchTimer);
      refetchTimer = null;
    }
    if (paletteSearch) {
      try { paletteSearch.cancel(); } catch { /* ignore */ }
    }
    if (stream) {
      try { stream.stop(); } catch { /* ignore */ }
      stream = null;
    }
  }

  function quit() {
    cleanup();
    if (typeof props.onQuit === "function") {
      props.onQuit();
      return;
    }
    try { renderer.destroy(); } catch { /* already destroyed */ }
  }

  // ---- bootstrap ----

  async function bootstrap() {
    if (bootInFlight) return;
    bootInFlight = true;
    setBootState("loading");
    setBootError(null);
    const config = cfg();
    if (!config.token || !String(config.token).trim()) {
      const view = startupErrorView({ token: config.token, error: null, baseUrl: config.baseUrl });
      setBootError(view);
      setBootState("error");
      bootInFlight = false;
      return;
    }
    try {
      const api = getApi();
      const [queues, backlog, dispatch, activity] = await Promise.all([
        api.getQueues(50),
        api.getBacklog(),
        api.getDispatch(100),
        api.getActivity(200, 200),
      ]);
      const min = minSnapshotCursor({ queues, backlog, dispatch, activity });
      const eventsRes = await api.getEvents(feedSinceForWindow(min, 200), 200);
      const snaps = {
        queues,
        backlog,
        dispatch,
        activity,
        eventsFeed: Array.isArray(eventsRes?.events) ? eventsRes.events : [],
      };
      const landing = landingSubTab(queues);
      let initial = createNavState({ landingSubTab: landing });
      initial = reconcileNavSelection(initial, snaps).nav;
      history = createHistory(snapshotOf(initial));
      historyInited = true;
      streamEverConnected = false;
      degradedNotified = false;
      setSnapshots(snaps);
      setNav(initial);
      setErrors({});
      setLoading({ queues: false, backlog: false, dispatch: false, activity: false, events: false });
      setModals([]);
      setBusy({});
      setBanner(null);
      setBootState("ready");
      startStream(minSnapshotCursor(snaps));
    } catch (err) {
      setBootError(describeStartupError(err, { baseUrl: cfg().baseUrl }));
      setBootState("error");
    } finally {
      bootInFlight = false;
    }
  }

  function retryStartup() {
    if (typeof props.reloadConfig === "function") {
      try {
        const next = props.reloadConfig();
        if (next) {
          setCfg(next);
          if (!props.api) apiClient = createApiClient(next);
        }
      } catch { /* keep previous config */ }
    }
    setBootError(null);
    void bootstrap();
  }

  // ---- refetch ----

  function scheduleRefetch(scopes: string[]) {
    let added = false;
    for (const s of scopes ?? []) {
      if (SCOPES.includes(s) && !pendingScopes.has(s)) {
        pendingScopes.add(s);
        added = true;
      }
    }
    if (!added && refetchTimer !== null) return;
    if (refetchTimer !== null) clearTimeout(refetchTimer);
    refetchTimer = setTimeout(() => {
      refetchTimer = null;
      const list = [...pendingScopes];
      pendingScopes.clear();
      if (list.length) void refetchScopes(list);
    }, props.refetchDebounceMs ?? 200);
    if (refetchTimer && typeof refetchTimer.unref === "function") refetchTimer.unref();
  }

  async function refetchOne(scope: string, opts: any = {}) {
    const api = getApi();
    try {
      if (scope === "queues") {
        const data = await api.getQueues(50);
        setSnapshots((prev: any) => ({ ...prev, queues: data }));
      } else if (scope === "backlog") {
        const data = await api.getBacklog();
        setSnapshots((prev: any) => ({ ...prev, backlog: data }));
      } else if (scope === "dispatch") {
        const data = await api.getDispatch(100);
        setSnapshots((prev: any) => ({ ...prev, dispatch: data }));
      } else if (scope === "activity") {
        const data = await api.getActivity(200, 200);
        setSnapshots((prev: any) => ({ ...prev, activity: data }));
      } else if (scope === "events") {
        const cur = opts.since ?? (stream?.cursor ?? streamState().cursor ?? minSnapshotCursor(snapshots()));
        const data = await api.getEvents(feedSinceForWindow(cur, 200), 200);
        const incoming = Array.isArray(data?.events) ? data.events : [];
        setSnapshots((prev: any) => ({
          ...prev,
          eventsFeed: opts.replaceEvents ? incoming : mergeEventRows(prev.eventsFeed ?? [], incoming, 1000),
        }));
      }
      setErrors((prev: any) => ({ ...prev, [scope]: null }));
    } catch (err) {
      setErrors((prev: any) => ({ ...prev, [scope]: shortError(err) }));
    } finally {
      setLoading((prev: any) => ({ ...prev, [scope]: false }));
    }
  }

  async function refetchScopes(scopes: string[], opts: any = {}) {
    const list = (scopes ?? []).filter((s) => SCOPES.includes(s));
    if (!list.length) return;
    setLoading((prev: any) => {
      const next = { ...prev };
      for (const s of list) next[s] = true;
      return next;
    });
    await Promise.all(list.map((scope) => refetchOne(scope, opts)));
  }

  // ---- stream ----

  function startStream(initialCursor: number) {
    if (stream) {
      try { stream.stop(); } catch { /* ignore */ }
      stream = null;
    }
    setStreamState({
      status: "connecting",
      cursor: initialCursor,
      serverCursor: initialCursor,
      lastActivityAt: Date.now(),
      lastError: null,
    });
    const overrides = props.streamOptions ?? {};
    stream = createOperatorStream({
      ...overrides,
      api: { openStream: (opts: any) => getApi().openStream(opts) },
      initialCursor,
      onHello: (payload: any) => {
        syncStreamState();
        const was = streamEverConnected;
        streamEverConnected = true;
        degradedNotified = false;
        if (was) void refetchScopes(["queues", "backlog", "dispatch", "activity"]);
      },
      onItem: (envelope: any, meta: any) => handleItem(envelope, meta),
      onInvalidate: (scopes: string[]) => scheduleRefetch(scopes),
      onReset: (payload: any) => handleReset(payload),
      onStatus: (status: string, state: any) => {
        setStreamState({ ...state });
        if (status === "degraded" && !degradedNotified) {
          degradedNotified = true;
          pushToast("warning", "SSE stream degraded after 30s of silence");
        }
      },
      onError: (err: any) => {
        setStreamState((prev: any) => ({ ...prev, lastError: err }));
      },
    });
    stream.start();
  }

  function syncStreamState() {
    if (!stream) return;
    try { setStreamState({ ...stream.state() }); } catch { /* ignore */ }
  }

  function handleItem(rawEnvelope: any, meta: any) {
    const id = rawEnvelope?.id ?? meta?.id;
    const envelope = rawEnvelope && rawEnvelope.id == null && id != null ? { ...rawEnvelope, id } : rawEnvelope;
    syncStreamState();
    const wasPaused = Boolean(nav().events.paused);
    if (wasPaused) {
      const already = (nav().events.buffered ?? []).some((e: any) => Number(e?.id) === Number(envelope?.id));
      setNav((prev: any) => {
        let next = prev;
        if (!already) next = bufferEvent(next, envelope);
        if (next.view !== "events") next = setEventsUnseen(next, true);
        return next;
      });
    } else {
      setSnapshots((prev: any) => ({
        ...prev,
        eventsFeed: mergeEventRows(prev.eventsFeed ?? [], [envelope], 1000),
      }));
      setNav((prev: any) => (prev.view !== "events" ? setEventsUnseen(prev, true) : prev));
    }
    scheduleRefetch(["queues", "backlog", "activity"]);
  }

  function handleReset(payload: any) {
    syncStreamState();
    const cursor = Number(payload?.cursor ?? stream?.cursor ?? 0);
    setNav((prev: any) => clearBufferedEvents(prev));
    pushToast("info", `stream reset (${payload?.reason ?? "reset"}); refetched snapshots`);
    void refetchScopes(["queues", "backlog", "dispatch", "activity", "events"], { replaceEvents: true, since: cursor });
  }

  // ---- history ----

  function commitJump(nextNav: any) {
    if (historyInited && history) {
      try { history.push(snapshotOf(nextNav)); } catch { /* ignore */ }
    }
    setNav(nextNav);
  }

  function goBack() {
    if (!historyInited || !history) return;
    const snap = history.back();
    if (!snap) return;
    let next = applySnapshot(nav(), snap);
    const res = reconcileNavSelection(next, snapshots());
    if (res.vanished) {
      pushToast("info", `restored selection ${res.vanishedKey ?? "item"} is gone; selected nearest item`);
    }
    next = res.nav;
    setNav(next);
  }

  function goForward() {
    if (!historyInited || !history) return;
    const snap = history.forward();
    if (!snap) return;
    let next = applySnapshot(nav(), snap);
    const res = reconcileNavSelection(next, snapshots());
    if (res.vanished) {
      pushToast("info", `restored selection ${res.vanishedKey ?? "item"} is gone; selected nearest item`);
    }
    next = res.nav;
    setNav(next);
  }

  createEffect(() => {
    if (bootState() !== "ready") return;
    const snaps = snapshots();
    if (!snaps.queues) return;
    let current = nav();
    const res = reconcileNavSelection(current, snaps);
    if (res.nav !== current) {
      setNav(res.nav);
      current = res.nav;
    }
    if (historyInited && history) {
      try { history.sync(snapshotOf(current)); } catch { /* ignore */ }
    }
  });

  // ---- view / navigation actions ----

  function switchView(view: string, subTab?: string) {
    let next = setView(nav(), view);
    if (subTab) next = setSubTab(next, subTab);
    commitJump(next);
  }

  function chooseSubTab(subTab: string) {
    commitJump(setSubTab(nav(), subTab));
  }

  function cycleSubTabAndCommit(direction: number) {
    const next = cycleSubTab(nav(), direction);
    if (next === nav()) return;
    commitJump(next);
  }

  function moveSelection(delta: number) {
    const list = rows();
    if (!list.length) return;
    const cur = selected();
    const curIdx = cur ? list.findIndex((r: any) => r.key === cur.key) : 0;
    const start = curIdx < 0 ? (delta >= 0 ? 0 : list.length - 1) : curIdx;
    const idx = Math.min(list.length - 1, Math.max(0, start + delta));
    const row = list[idx];
    setNav((prev: any) => selectKey(prev, row.key, idx));
  }

  function jumpSelectionEdge(edge: "top" | "bottom") {
    const list = rows();
    if (!list.length) return;
    const idx = edge === "top" ? 0 : list.length - 1;
    const row = list[idx];
    setNav((prev: any) => selectKey(prev, row.key, idx));
  }

  function openDetail() {
    if (bootState() !== "ready") return;
    const n = nav();
    if (n.view === "events") {
      const row = selected();
      if (!row) return;
      const ev = row.raw ?? null;
      if (!ev) return;
      const links = eventDetailLinks(ev);
      setModals((list) => [...list, { kind: "eventDetail", id: ++modalSeq, event: ev, links, selectedLink: 0 }]);
      return;
    }
    if (wide()) {
      setNav(setFocus(nav(), "detail"));
    } else {
      setNav(setOverlay(nav(), true));
    }
  }

  function toggleTabDetail() {
    if (bootState() !== "ready") return;
    const n = nav();
    if (n.view === "events") {
      if (!n.overlay && n.focus === "list") openDetail();
      return;
    }
    if (wide()) {
      setNav(setFocus(nav(), n.focus === "detail" ? "list" : "detail"));
    } else {
      setNav(setOverlay(nav(), !n.overlay));
    }
  }

  // ---- filters / pickers ----

  function openFilterModal() {
    const n = nav();
    const tab = tabStateFor(n);
    let fields: any[];
    if (n.view === "events") {
      fields = [
        { name: "kindFilter", label: "Kind prefix (e.g. task.*)", value: tab.kindFilter ?? "", placeholder: "task.*", hint: "prefix match" },
        { name: "itemFilter", label: "Item ID or title", value: tab.itemFilter ?? "", placeholder: "ITM-...", hint: "substring" },
        { name: "actorFilter", label: "Actor", value: tab.actorFilter ?? "", placeholder: "operator", hint: "substring" },
        { name: "filter", label: "Free text", value: tab.filter ?? "", placeholder: "task.done ...", hint: "all fields" },
      ];
    } else {
      fields = [
        {
          name: "filter",
          label: `Filter ${currentViewLabel()}`,
          value: tab.filter ?? "",
          placeholder: "id, title, assignee, capabilities ...",
          hint: "space-separated terms must all match",
        },
      ];
    }
    queueMicrotask(() => {
      setModals((list) => [...list, { kind: "filter", id: ++modalSeq, fields, focusIndex: 0 }]);
    });
  }

  function applyFilterModal(top: any) {
    const values: Record<string, string> = {};
    for (const f of top.fields ?? []) values[f.name] = String(f.value ?? "");
    const n = nav();
    if (n.view === "events") {
      setNav((prev: any) => {
        let next = setTabFilter(prev, "kindFilter", values.kindFilter.trim());
        next = setTabFilter(next, "itemFilter", values.itemFilter.trim());
        next = setTabFilter(next, "actorFilter", values.actorFilter.trim());
        next = setFilter(next, values.filter.trim());
        return next;
      });
    } else {
      setNav((prev: any) => setFilter(prev, String(values.filter ?? "").trim()));
    }
    popModal();
  }

  function openEpicPicker() {
    const n = nav();
    const tab = tabStateFor(n, "backlog", "main");
    const epics = snapshots().backlog?.epics ?? [];
    const entries = [
      { id: null, label: "All epics", subtitle: "clear epic filter" },
      ...epics.map((e: any) => ({ id: e.id, label: `${e.id} ${e.title}`, subtitle: `${e.status ?? ""} · P${e.priority ?? "—"}` })),
    ];
    const selectedIndex = Math.max(0, entries.findIndex((e: any) => e.id === (tab.epicId ?? null)));
    setModals((list) => [...list, { kind: "choice", id: ++modalSeq, title: "Filter by epic", entries, selectedIndex }]);
  }

  function chooseEpic(entry: any) {
    popModal();
    setNav((prev: any) => setBacklogEpic(prev, entry.id));
  }

  // ---- palette / search ----

  function ensurePaletteSearch() {
    if (paletteSearch) return paletteSearch;
    paletteSearch = createItemSearch({
      searchFn: (q: string, limit: number, opts: any) => getApi().search(q, limit, opts),
      debounceMs: props.paletteDebounceMs ?? 150,
      onState: (st: any) => {
        if (activePaletteModalId == null) return;
        setModals((list) =>
          list.map((m: any) => (m.kind === "palette" && m.id === activePaletteModalId ? { ...m, search: st } : m))
        );
      },
    });
    return paletteSearch;
  }

  function openPalette() {
    const id = ++modalSeq;
    activePaletteModalId = id;
    const search = ensurePaletteSearch();
    search.cancel();
    // Defer mounting input-bearing modals so the opening keypress cannot also be typed into them.
    queueMicrotask(() => {
      setModals((list) => [
        ...list,
        { kind: "palette", id, query: "", selected: 0, search: { query: "", loading: false, items: [], error: null } },
      ]);
    });
  }

  function paletteContents(top: any) {
    const base = buildPaletteEntries({
      nav: nav(),
      snapshots: snapshots(),
      searchItems: Array.isArray(top.search?.items) ? top.search.items : [],
      historyBack: history?.peekBack?.() ?? null,
      historyForward: history?.peekForward?.() ?? null,
    });
    const filtered = filterPaletteEntries(base, top.query ?? "");
    const flat = flattenPaletteGroups(filtered.groups);
    return { entries: flat, count: filtered.count, total: filtered.total };
  }

  function updatePaletteQuery(value: string) {
    const top = topModal();
    if (!top || top.kind !== "palette") return;
    setModals((list) => {
      const last = list[list.length - 1];
      if (!last || last.kind !== "palette") return list;
      return [...list.slice(0, -1), { ...last, query: value, selected: 0 }];
    });
    ensurePaletteSearch().update(value);
  }

  function moveSelectionInTop(delta: number) {
    const top = topModal();
    if (!top) return;
    if (top.kind === "palette") {
      const { entries } = paletteContents(top);
      if (!entries.length) return;
      const cur = Math.min(Math.max(0, top.selected ?? 0), entries.length - 1);
      const nextIdx = (cur + delta + entries.length) % entries.length;
      setModals((list) => {
        const last = list[list.length - 1];
        if (!last || last.kind !== "palette") return list;
        return [...list.slice(0, -1), { ...last, selected: nextIdx }];
      });
    } else if (top.kind === "choice") {
      if (!top.entries?.length) return;
      const nextIdx = (top.selectedIndex + delta + top.entries.length) % top.entries.length;
      updateTopModal((m: any) => ({ ...m, selectedIndex: nextIdx }));
    } else if (top.kind === "eventDetail") {
      const links = top.links ?? [];
      if (!links.length) return;
      const nextIdx = Math.min(links.length - 1, Math.max(0, top.selectedLink + delta));
      updateTopModal((m: any) => ({ ...m, selectedLink: nextIdx }));
    }
  }

  function runPaletteEntry(entry: any, index: number) {
    if (!entry || entry.disabled || !entry.run) return;
    const run = entry.run;
    if (run.type === "view") {
      popModal();
      switchView(run.view, run.subTab);
      return;
    }
    if (run.type === "item") {
      popModal();
      jumpToItem(run.item, { openDetail: true });
      return;
    }
    if (run.type === "action") {
      popModal();
      openAction(run.action, run.target);
      return;
    }
    if (run.type === "clearFilters") {
      popModal();
      setNav((prev: any) => clearFilters(prev));
      return;
    }
    if (run.type === "reconnect") {
      popModal();
      reconnectAll();
      return;
    }
    if (run.type === "help") {
      setModals((list) => [...list.slice(0, -1), { kind: "help", id: ++modalSeq }]);
      return;
    }
    if (run.type === "back") {
      popModal();
      goBack();
      return;
    }
    if (run.type === "forward") {
      popModal();
      goForward();
      return;
    }
  }

  function enrichItemForJump(item: any) {
    const found = findBacklogItem(snapshots().backlog, item?.id);
    if (!found) return item;
    const node: any = found.item;
    const ancestors = found.ancestors ?? [];
    const epic = ancestors.find((a: any) => a.kind === "epic");
    const story = ancestors.find((a: any) => a.kind === "story");
    return {
      ...item,
      id: node.id ?? item.id,
      kind: node.kind ?? item.kind ?? "task",
      title: node.title ?? item.title ?? "",
      status: node.status ?? item.status ?? null,
      epicId: node.epicId ?? epic?.id ?? item.epicId ?? null,
      storyId: node.storyId ?? story?.id ?? item.storyId ?? null,
      parentId: node.parentId ?? (found.depth >= 2 ? story?.id ?? null : null) ?? item.parentId ?? null,
      terminal: ["done", "cancelled"].includes(node.status) || Boolean(item.terminal),
    };
  }

  function jumpToItem(rawItem: any, opts: { openDetail?: boolean } = {}) {
    if (!rawItem?.id) return;
    const item = enrichItemForJump(rawItem);
    let next = setView(nav(), "backlog");
    next = revealBacklogItem(next, item);
    next = pushRecent(next, item);
    if (opts.openDetail) {
      if (wide()) next = setFocus(next, "detail");
      else next = { ...next, overlay: true };
    }
    commitJump(next);
  }

  function reconnectAll() {
    const cursor = stream?.cursor ?? streamState().cursor ?? 0;
    if (stream) {
      try { stream.stop(); } catch { /* ignore */ }
      stream = null;
    }
    streamEverConnected = false;
    startStream(cursor);
    void refetchScopes(["queues", "backlog", "dispatch", "activity"]);
  }

  // ---- action modals ----

  function normalizeActionError(err: any) {
    if (err && typeof err === "object") return err;
    return { code: "error", message: String(err ?? "action failed") };
  }

  function updateActionModal(modalId: number, updater: any) {
    setModals((list) =>
      list.map((m: any) => {
        if (m.kind !== "action" || m.id !== modalId) return m;
        const nextDesc = typeof updater === "function" ? updater(m.descriptor) : { ...m.descriptor, ...updater };
        if (!nextDesc) return m;
        return { ...m, descriptor: nextDesc };
      })
    );
  }

  function updateTopModal(updater: any) {
    setModals((list) => {
      if (!list.length) return list;
      const last = list[list.length - 1];
      const next = updater(last);
      if (!next) return list;
      return [...list.slice(0, -1), next];
    });
  }

  function popModal() {
    const list = modals();
    if (!list.length) return;
    const top = list[list.length - 1];
    if (top.kind === "palette") {
      activePaletteModalId = null;
      if (paletteSearch) {
        try { paletteSearch.cancel(); } catch { /* ignore */ }
      }
    }
    let nextBanner: any = null;
    if (top.kind === "action") {
      const d = top.descriptor;
      if (d.type === "result" && d.tone === "warning" && !d.pending) {
        nextBanner = { tone: "warning", text: `${d.title}: ${d.message}${d.lines?.length ? ` — ${d.lines.filter((l: string) => l.startsWith("×") || l.startsWith("warning:")).join("; ")}` : ""}` };
      } else if (d.error && !d.pending) {
        nextBanner = { tone: "error", text: `${d.action ?? d.title} failed: ${formatActionError(d.error)}` };
      }
    }
    setModals((prev) => prev.slice(0, -1));
    if (nextBanner) setBanner(nextBanner);
  }

  function removeModals(predicate: (m: any) => boolean) {
    setModals((prev) => prev.filter((m) => !predicate(m)));
  }

  function busyKeyFor(action: string, data: any, fields: any = {}) {
    if (action === "merge-detect" || action === "release-epic") {
      const repoPath = String(fields.repoPath ?? data?.repoPath ?? "").trim();
      return actionBusyKey(action, repoPath || "repo");
    }
    if (action === "webhook-test" || action === "webhook-revoke") {
      const target = `${data?.topic ?? "dispatch"}/${data?.id ?? ""}`;
      return actionBusyKey(action, target);
    }
    const target = data?.taskId ?? data?.id ?? "";
    return actionBusyKey(action, target);
  }

  function isBusyTarget(action: string, data: any, fields: any = {}) {
    const key = busyKeyFor(action, data, fields);
    return Boolean(busy()[key]);
  }

  function makeActionDescriptor(action: string, target: any) {
    const repoPath = cfg().repo ?? null;
    switch (action) {
      case "hitl-resolve":
        return makeHitlResolveDialog(target);
      case "resume":
        return makeResumeDialog(target);
      case "assign":
        return makeAssignDialog(target);
      case "merge-detect":
        return makeMergeDialog({ row: target, repoPath });
      case "release-epic":
        return makeReleaseDialog({ row: target, repoPath });
      case "webhook-test":
        return makeWebhookTestDialog(target);
      case "webhook-revoke":
        return makeWebhookRevokeDialog(target);
      default:
        return null;
    }
  }

  function openAction(action: string, target: any, opts: { nested?: boolean } = {}) {
    if (!action) return;
    if (action === "webhook-revoke" && opts.nested) {
      const descriptor = makeWebhookRevokeDialog(target, { nested: true });
      queueMicrotask(() => setModals((list) => [...list, { kind: "action", id: ++modalSeq, descriptor }]));
      return;
    }
    const descriptor = makeActionDescriptor(action, target);
    if (!descriptor) return;
    const isRepoAction = action === "merge-detect" || action === "release-epic";
    if (!isRepoAction && isBusyTarget(action, descriptor.data ?? {})) {
      queueMicrotask(() => setModals((list) => [
        ...list,
        {
          kind: "action",
          id: ++modalSeq,
          descriptor: {
            type: "result",
            action: null,
            resultKind: "info",
            title: "Action in progress",
            subtitle: action,
            message: `${action} is already in flight for this target. Wait for it to settle.`,
            lines: [],
            tone: "warning",
            data: {},
            extraKeys: {},
            pending: false,
            error: null,
          },
        },
      ]));
      return;
    }
    queueMicrotask(() => setModals((list) => [...list, { kind: "action", id: ++modalSeq, descriptor }]));
  }

  function openActionFromSelection(action: string) {
    const desc = actionDescriptors(nav(), snapshots()).find((d: any) => d.id === action);
    if (!desc || !desc.available) return;
    openAction(action, desc.target);
  }

  function onActionFieldInput(name: string, value: string) {
    const top = topModal();
    if (!top || top.kind !== "action") return;
    updateActionModal(top.id, (d: any) => ({
      ...d,
      error: null,
      fields: (d.fields ?? []).map((f: any) => (f.name === name ? { ...f, value, error: null } : f)),
    }));
  }

  function fieldValuesOf(descriptor: any) {
    const values: Record<string, string> = {};
    for (const f of descriptor.fields ?? []) values[f.name] = String(f.value ?? "");
    return values;
  }

  function setFormErrors(modalId: number, errors: Record<string, string | null | undefined>) {
    updateActionModal(modalId, (d: any) => ({
      ...d,
      error: null,
      fields: (d.fields ?? []).map((f: any) => ({ ...f, error: errors[f.name] ?? null })),
    }));
  }

  function prepareActionBody(descriptor: any) {
    const action = descriptor.action;
    const vals = fieldValuesOf(descriptor);
    const data = descriptor.data ?? {};
    if (action === "hitl-resolve") {
      return { ok: true, body: buildHitlResolveBody({ taskId: data.taskId, note: vals.note }), fields: vals, context: { taskId: data.taskId } };
    }
    if (action === "resume") {
      return { ok: true, body: buildResumeBody({ taskId: data.taskId }), fields: vals, context: { taskId: data.taskId } };
    }
    if (action === "assign") {
      const result = validateAssignForm({ id: data.id, agent: vals.agent, harness: vals.harness, capabilities: vals.capabilities });
      if (!result.ok) return { ok: false, errors: result.errors };
      return {
        ok: true,
        body: buildAssignBody({ id: data.id, agent: vals.agent, harness: vals.harness, capabilities: vals.capabilities }),
        fields: vals,
        context: { id: data.id },
      };
    }
    if (action === "webhook-test") {
      return {
        ok: true,
        body: buildWebhookTestBody({ topic: data.topic, id: data.id, harness: data.harness }),
        fields: vals,
        context: { topic: data.topic, id: data.id },
      };
    }
    if (action === "webhook-revoke") {
      return {
        ok: true,
        body: buildWebhookRevokeBody({ topic: data.topic, id: data.id }),
        fields: vals,
        context: { topic: data.topic, id: data.id, target: `${data.topic ?? "dispatch"}/${data.id ?? ""}` },
      };
    }
    if (action === "merge-detect") {
      const repoPath = String(vals.repoPath ?? data.repoPath ?? "").trim();
      const dryRun = data.dryRun !== false;
      const result = validateMergeForm({ repoPath });
      if (!result.ok) return { ok: false, errors: result.errors };
      return {
        ok: true,
        body: buildMergeBody({ repoPath, dryRun }),
        fields: { ...vals, repoPath },
        context: { repoPath, dryRun },
      };
    }
    if (action === "release-epic") {
      const form = {
        repoPath: vals.repoPath ?? data.repoPath ?? "",
        epicId: vals.epicId ?? data.epicId ?? "",
        taskId: vals.taskId ?? "",
        version: vals.version ?? "",
        base: vals.base ?? "",
      };
      const result = validateReleaseForm(form);
      if (!result.ok) return { ok: false, errors: result.errors };
      return {
        ok: true,
        body: buildReleaseBody(form),
        fields: form,
        context: { repoPath: form.repoPath, epicId: form.epicId, taskId: form.taskId },
      };
    }
    return { ok: false, errors: {} };
  }

  async function submitAction(entry: any) {
    const descriptor = entry.descriptor;
    if (!descriptor || descriptor.pending || descriptor.type === "result") return;
    const action = descriptor.action;
    if (!action) return;
    const prepared = prepareActionBody(descriptor);
    if (!prepared.ok) {
      const errors = prepared.errors ?? {};
      if (Object.keys(errors).length) {
        setFormErrors(entry.id, errors);
        if (errors.id) updateActionModal(entry.id, (d: any) => ({ ...d, error: { code: "invalid_args", message: errors.id } }));
      }
      return;
    }
    const data = descriptor.data ?? {};
    const busyKey = busyKeyFor(action, data, prepared.fields);
    if (busy()[busyKey]) {
      updateActionModal(entry.id, (d: any) => ({
        ...d,
        pending: false,
        error: { code: "action_in_progress", message: `${action} is already in progress for this target` },
      }));
      return;
    }
    const isRepoAction = action === "merge-detect" || action === "release-epic";
    if (isRepoAction) {
      const repoPath = prepared.context?.repoPath;
      const conflict = Object.keys(busy()).find((k) => k.endsWith(`:${repoPath}`));
      if (conflict) {
        updateActionModal(entry.id, (d: any) => ({
          ...d,
          pending: false,
          error: { code: "action_in_progress", message: `another repo action is in progress for ${repoPath}` },
        }));
        return;
      }
    }

    let nextSelectionKey: string | null = null;
    if (action === "hitl-resolve") {
      const beforeRows = visibleRows(nav(), snapshots());
      nextSelectionKey = selectionAfterRemoval(beforeRows, data.taskId);
    }

    setBusy((prev: any) => ({
      ...prev,
      [busyKey]: { action, target: busyKey, startedAt: Date.now() },
    }));
    updateActionModal(entry.id, (d: any) => ({
      ...d,
      pending: true,
      error: null,
      fields: (d.fields ?? []).map((f: any) => ({ ...f, error: null })),
    }));

    try {
      const res = await getApi().postAction(action, prepared.body);
      setBusy((prev: any) => {
        const next = { ...prev };
        delete next[busyKey];
        return next;
      });
      if (nextSelectionKey) {
        setNav((prev: any) => {
          const list = visibleRows(prev, snapshots());
          const idx = list.findIndex((r: any) => r.key === nextSelectionKey);
          if (idx >= 0) return selectKey(prev, nextSelectionKey, idx);
          return prev;
        });
      }
      const result = res?.result ?? res;
      const described = describeActionResult(action, result, prepared.context ?? {});
      const effectiveDescriptor = {
        ...descriptor,
        data: {
          ...(descriptor.data ?? {}),
          ...(prepared.context ?? {}),
          ...(prepared.fields?.repoPath ? { repoPath: prepared.fields.repoPath } : {}),
        },
      };
      void refetchScopes(actionRefreshScopes(action));
      handleActionSuccess(entry, action, result, described, effectiveDescriptor, prepared);
    } catch (err) {
      setBusy((prev: any) => {
        const next = { ...prev };
        delete next[busyKey];
        return next;
      });
      const normalized = normalizeActionError(err);
      const stillOpen = modals().some((m: any) => m.kind === "action" && m.id === entry.id);
      if (stillOpen) {
        updateActionModal(entry.id, (d: any) => ({ ...d, pending: false, error: normalized }));
      } else {
        setBanner({ tone: "error", text: `${action} failed: ${formatActionError(normalized)}` });
      }
    }
  }

  function handleActionSuccess(entry: any, action: string, result: any, described: any, descriptor: any, prepared: any) {
    const d = descriptor;
    const data = d.data ?? {};
    pushToast(described.kind === "warning" ? "warning" : "success", described.message, {
      signature: `${action}:${described.kind}:${described.message}`,
    });
    if (described.warning) {
      const warningLine = (described.lines ?? []).find((l: string) => String(l).startsWith("warning:")) ?? "";
      setBanner({
        tone: "warning",
        text: `${described.message}${warningLine ? ` — ${warningLine}` : " — warning"}`,
      });
    }
    const existing = modals().some((m: any) => m.kind === "action" && m.id === entry.id);
    if (action === "webhook-test") {
      const nextDesc = makeWebhookTestResult(d, result);
      if (existing) updateActionModal(entry.id, () => nextDesc);
      return;
    }
    if (action === "merge-detect") {
      const dryRun = data.dryRun !== false;
      const nextDesc = dryRun ? makeMergePreviewResult(d, result) : makeMergeApplyResult(d, result);
      if (existing) updateActionModal(entry.id, () => nextDesc);
      return;
    }
    if (action === "release-epic") {
      const nextDesc = makeReleaseResult(d, result);
      if (existing) updateActionModal(entry.id, () => nextDesc);
      return;
    }
    if (action === "webhook-revoke" && data.nested) {
      setModals((list) => {
        let filtered = list.filter((m: any) => m.id !== entry.id);
        const last = filtered[filtered.length - 1];
        if (last && last.kind === "action" && last.descriptor?.resultKind === "webhook-test") {
          filtered = filtered.slice(0, -1);
        }
        return filtered;
      });
      return;
    }
    if (existing) removeModals((m: any) => m.id === entry.id);
  }

  function handleActionResultExtra(top: any, extra: string) {
    const d = top.descriptor;
    const data = d.data ?? {};
    if (extra === "apply-merge") {
      const repoPath = String(data.repoPath ?? "").trim();
      if (!repoPath) return;
      const row = data.taskId || data.epicId
        ? { id: data.taskId, epicId: data.epicId, title: data.title }
        : null;
      setModals((list) => {
        const withoutTop = list.slice(0, -1);
        return [...withoutTop, { kind: "action", id: ++modalSeq, descriptor: makeMergeApplyConfirm({ repoPath, row }) }];
      });
      return;
    }
    if (extra === "revoke-failed") {
      const failed = Array.isArray(data.failed) ? data.failed : [];
      const first = failed[0];
      if (!first) return;
      const id = first.id ?? first.endpoint ?? first.webhookId ?? first.webhook_id;
      if (!id) {
        pushToast("warning", "failed endpoint id is missing from the test result");
        return;
      }
      const row = {
        topic: first.topic ?? data.topic ?? "dispatch",
        id,
        harness: first.harness ?? data.harness ?? null,
      };
      openAction("webhook-revoke", row, { nested: true });
    }
  }

  // ---- events pausing/follow ----

  function togglePauseEvents() {
    const n = nav();
    if (!n.events.paused) {
      setNav(setEventsPaused(n, true));
      return;
    }
    const buffered = n.events.buffered ?? [];
    setSnapshots((prev: any) => ({
      ...prev,
      eventsFeed: resumeEvents(prev.eventsFeed ?? [], buffered, 1000).rows,
    }));
    setNav((prev: any) => {
      let next = clearBufferedEvents(prev);
      next = setEventsPaused(next, false);
      if (next.view === "events") next = setEventsUnseen(next, false);
      return next;
    });
    if (buffered.length) pushToast("info", `resumed event ingestion (${buffered.length} buffered applied)`);
  }

  function followEvents() {
    setNav((prev: any) => setEventsFollow(prev, true));
  }

  // ---- modal key helpers ----

  function modalUsesInput(top: any) {
    if (!top) return false;
    if (top.kind === "palette" || top.kind === "filter") return true;
    if (top.kind === "action" && top.descriptor?.type === "form") return true;
    return false;
  }

  function moveFormFocus(top: any, delta: number) {
    if (top.kind === "filter") {
      const count = top.fields?.length ?? 0;
      if (!count) return;
      updateTopModal((m: any) => ({ ...m, focusIndex: nextFieldIndex(m.focusIndex ?? 0, count, delta) }));
      return;
    }
    if (top.kind === "action" && top.descriptor?.type === "form") {
      const count = top.descriptor.fields?.length ?? 0;
      if (!count) return;
      updateActionModal(top.id, (d: any) => ({ ...d, focusIndex: nextFieldIndex(d.focusIndex ?? 0, count, delta) }));
    }
  }

  function matchExtraKey(extraKeys: Record<string, string> | undefined, key: any) {
    if (!extraKeys) return null;
    const norm = normalizeKey(key);
    const candidates: string[] = [norm];
    const name = String(key?.name ?? "");
    if (name.length === 1) {
      candidates.push(name.toLowerCase());
      if (key?.shift || /[A-Z]/.test(name)) candidates.push(name.toUpperCase());
    }
    const base = norm.split("+").pop();
    if (base) {
      candidates.push(base);
      candidates.push(base.toUpperCase());
    }
    if (norm.startsWith("shift+")) {
      const tail = norm.slice(6);
      candidates.push(tail.toUpperCase());
    }
    for (const c of candidates) {
      if (c && extraKeys[c]) return extraKeys[c];
    }
    return null;
  }

  function handleModalKey(key: any, top: any) {
    if (top.kind === "action") {
      const d = top.descriptor;
      if (d.type === "result" && d.extraKeys) {
        const extra = matchExtraKey(d.extraKeys, key);
        if (extra) {
          handleActionResultExtra(top, extra);
          return;
        }
      }
    }
    const layers = modalUsesInput(top) ? ["input", "modal"] : ["modal"];
    const hit = keymap.resolve(key, { layers });
    if (!hit) return;
    switch (hit.id) {
      case "modal.escape":
      case "modal.cancel":
        popModal();
        return;
      case "modal.submit":
        handleModalSubmit(top);
        return;
      case "modal.up":
        moveSelectionInTop(-1);
        return;
      case "modal.down":
        moveSelectionInTop(1);
        return;
      case "modal.tab":
        moveFormFocus(top, 1);
        return;
      case "modal.shiftTab":
        moveFormFocus(top, -1);
        return;
      default:
        return;
    }
  }

  function handleModalSubmit(top: any) {
    if (top.kind === "palette") {
      const { entries } = paletteContents(top);
      if (!entries.length) return;
      const idx = Math.min(Math.max(0, top.selected ?? 0), entries.length - 1);
      runPaletteEntry(entries[idx], idx);
      return;
    }
    if (top.kind === "filter") {
      applyFilterModal(top);
      return;
    }
    if (top.kind === "help") {
      popModal();
      return;
    }
    if (top.kind === "choice") {
      const choice = top.entries?.[top.selectedIndex];
      if (!choice) return;
      if (top.title === "Filter by epic") {
        chooseEpic(choice);
      } else {
        popModal();
      }
      return;
    }
    if (top.kind === "eventDetail") {
      const link = top.links?.[top.selectedLink];
      if (!link) {
        popModal();
        return;
      }
      popModal();
      jumpToItem(link, { openDetail: true });
      return;
    }
    if (top.kind === "action") {
      const d = top.descriptor;
      if (d.type === "result") {
        popModal();
        return;
      }
      if (d.pending) return;
      void submitAction(top);
    }
  }

  // ---- root key handler ----

  function handleRootHit(id: string, key: any) {
    const n = nav();
    switch (id) {
      case "app.palette":
        openPalette();
        return;
      case "app.help":
        setModals((list) => [...list, { kind: "help", id: ++modalSeq }]);
        return;
      case "app.quit":
      case "app.cancel":
        quit();
        return;
      case "app.retry":
        retryFailed();
        return;
      case "view.queues":
        switchView("queues");
        return;
      case "view.backlog":
        switchView("backlog");
        return;
      case "view.dispatch":
        switchView("dispatch");
        return;
      case "view.activity":
        switchView("activity");
        return;
      case "view.events":
        switchView("events");
        return;
      case "history.back":
        goBack();
        return;
      case "history.forward":
        goForward();
        return;
      case "subtabs.prev":
        cycleSubTabAndCommit(-1);
        return;
      case "subtabs.next":
        cycleSubTabAndCommit(1);
        return;
      case "list.move": {
        const norm = normalizeKey(key);
        if (norm === "up" || norm === "k") moveSelection(-1);
        else moveSelection(1);
        return;
      }
      case "list.pageUp":
        moveSelection(-10);
        return;
      case "list.pageDown":
        moveSelection(10);
        return;
      case "list.top":
        jumpSelectionEdge("top");
        return;
      case "list.bottom":
        jumpSelectionEdge("bottom");
        return;
      case "focus.detail":
        toggleTabDetail();
        return;
      case "open.detail":
        openDetail();
        return;
      case "filter.open":
        openFilterModal();
        return;
      case "filter.clear":
        setNav((prev: any) => clearFilters(prev));
        return;
      case "filter.status": {
        if (n.view === "events") return;
        const sub = n.view === "backlog" ? "main" : currentSubTab(n);
        setNav((prev: any) => cycleStatusFilter(prev, statusOptionsFor(prev.view, sub)));
        return;
      }
      case "queue.resolve":
        if (n.view !== "queues") return;
        openActionFromSelection("hitl-resolve");
        return;
      case "queue.resume":
        if (n.view !== "queues") return;
        openActionFromSelection("resume");
        return;
      case "queue.assign":
        if (n.view !== "queues") return;
        openActionFromSelection("assign");
        return;
      case "queue.merge":
        if (n.view !== "queues") return;
        openActionFromSelection("merge-detect");
        return;
      case "queue.release":
        if (n.view !== "queues") return;
        openActionFromSelection("release-epic");
        return;
      case "backlog.toggleFold": {
        if (n.view !== "backlog") return;
        const row: any = selected();
        if (!row?.hasChildren) return;
        const tab = tabStateFor(n, "backlog", "main");
        const isCollapsed = (tab.collapsed ?? []).includes(row.key);
        const norm = normalizeKey(key);
        if ((norm === "h" || norm === "left") && !isCollapsed) setNav((prev: any) => toggleBacklogFold(prev, row.key));
        else if ((norm === "l" || norm === "right") && isCollapsed) setNav((prev: any) => toggleBacklogFold(prev, row.key));
        return;
      }
      case "backlog.epic":
        if (n.view !== "backlog") return;
        openEpicPicker();
        return;
      case "backlog.terminal":
        if (n.view !== "backlog") return;
        setNav((prev: any) => toggleBacklogTerminal(prev));
        return;
      case "dispatch.test":
        if (n.view !== "dispatch") return;
        openActionFromSelection("webhook-test");
        return;
      case "dispatch.revoke":
        if (n.view !== "dispatch") return;
        openActionFromSelection("webhook-revoke");
        return;
      case "events.pause":
        if (n.view !== "events") return;
        togglePauseEvents();
        return;
      case "events.follow":
        if (n.view !== "events") return;
        followEvents();
        return;
      case "detail.back":
        if (n.overlay) setNav(setOverlay(nav(), false));
        else setNav(setFocus(nav(), "list"));
        return;
      default:
        return;
    }
  }

  function retryFailed() {
    const errs = errors();
    const failed = SCOPES.filter((s) => errs[s]);
    const scopes = failed.length ? failed : ["queues", "backlog", "dispatch", "activity"];
    void refetchScopes(scopes);
    if (stream && stream.status !== "live") {
      const cursor = stream.cursor ?? streamState().cursor ?? 0;
      try { stream.stop(); } catch { /* ignore */ }
      stream = null;
      startStream(cursor);
    }
  }

  useKeyboard((key: any) => {
    if (key?.eventType === "release") return;
    if (bootState() !== "ready") {
      const norm = normalizeKey(key);
      if (norm === "ctrl+c" || norm === "q") {
        quit();
      } else if (bootState() === "error" && (norm === "enter" || norm === "r" || norm === "ctrl+r")) {
        retryStartup();
      }
      return;
    }
    const top = topModal();
    if (top) {
      handleModalKey(key, top);
      return;
    }
    const n = nav();
    const layers = n.focus === "detail" || n.overlay ? ["detail", "root"] : ["root"];
    const hit = keymap.resolve(key, { layers });
    if (!hit) {
      if (normalizeKey(key) === "esc" && banner()) setBanner(null);
      return;
    }
    handleRootHit(hit.id, key);
  });

  onMount(() => {
    const clock = setInterval(() => setNow(Date.now()), props.clockIntervalMs ?? 1000);
    if (clock && typeof clock.unref === "function") clock.unref();
    const toastTimer = setInterval(() => {
      const expired = toasts.tick();
      if (expired.length) syncToasts();
    }, 500);
    if (toastTimer && typeof toastTimer.unref === "function") toastTimer.unref();
    onCleanup(() => {
      clearInterval(clock);
      clearInterval(toastTimer);
      cleanup();
    });
    void bootstrap();
  });

  onCleanup(() => cleanup());

  // ---- render ----

  const footerHints = () => {
    const n = nav();
    const ids: string[] = [];
    if (n.focus === "detail" || n.overlay) {
      ids.push("detail.back", "app.palette", "app.help");
    } else if (n.view === "queues") {
      ids.push("queue.resolve", "queue.resume", "queue.assign", "queue.merge", "queue.release", "filter.open", "filter.status", "filter.clear", "focus.detail");
    } else if (n.view === "backlog") {
      ids.push("backlog.toggleFold", "backlog.epic", "backlog.terminal", "filter.status", "filter.open", "filter.clear", "focus.detail");
    } else if (n.view === "dispatch") {
      if (n.subTabs.dispatch === "endpoints") ids.push("dispatch.test", "dispatch.revoke");
      ids.push("subtabs.prev", "filter.status", "filter.open", "filter.clear", "focus.detail");
    } else if (n.view === "activity") {
      ids.push("subtabs.prev", "filter.status", "filter.open", "filter.clear", "focus.detail");
    } else if (n.view === "events") {
      ids.push("events.pause", "events.follow", "filter.open", "filter.clear", "open.detail");
    }
    ids.push("history.back", "app.palette");
    const descriptors = n.view === "queues" ? actionDescriptors(n, snapshots()) : [];
    const unavailable = new Set(descriptors.filter((d: any) => !d.available).map((d: any) => {
      if (d.id === "hitl-resolve") return "queue.resolve";
      if (d.id === "resume") return "queue.resume";
      if (d.id === "assign") return "queue.assign";
      if (d.id === "merge-detect") return "queue.merge";
      if (d.id === "release-epic") return "queue.release";
      return d.id;
    }));
    const disabled = (id: string) => (unavailable.has(id) ? "unavailable" : null);
    const seen = new Set<string>();
    return keymap.footerHints(ids, { disabled }).filter((h: any) => {
      if (seen.has(h.id)) return false;
      seen.add(h.id);
      return true;
    }).map((h: any) => ({ key: h.key, label: h.label, disabled: h.disabled }));
  };

  const paletteEntries = () => paletteContents(topModal()).entries;
  const paletteSelectedIndex = () => {
    const entries = paletteEntries();
    return Math.min(Math.max(0, topModal()?.selected ?? 0), Math.max(0, entries.length - 1));
  };

  return (
    <box flexDirection="column" width="100%" height="100%" backgroundColor={theme.bg} position="relative">
      <Show
        when={bootState() === "ready"}
        fallback={
          <Show
            when={bootState() === "loading"}
            fallback={
              <box flexGrow={1} flexDirection="column" alignItems="center" justifyContent="center" paddingX={4} gap={1}>
                <text fg={theme.danger} attributes={TextAttributes.BOLD}>{bootError()?.title ?? "Startup failed"}</text>
                <text fg={theme.text} wrapMode="word">{bootError()?.message ?? ""}</text>
                <text fg={theme.muted} wrapMode="word">{bootError()?.hint ?? ""}</text>
                <Show when={bootError()?.code}>
                  <text fg={theme.dim}>{`code ${bootError()?.code}${bootError()?.status ? ` · HTTP ${bootError()?.status}` : ""}`}</text>
                </Show>
                <box marginTop={1} flexDirection="row" gap={2}>
                  <text fg={theme.muted}><span fg={theme.accent}>Enter</span> / <span fg={theme.accent}>r</span> retry</text>
                  <text fg={theme.muted}><span fg={theme.accent}>q</span> / <span fg={theme.accent}>Ctrl+C</span> quit</text>
                </box>
                <text fg={theme.dim}>{`daemon ${cfg().baseUrl}`}</text>
              </box>
            }
          >
            <box flexGrow={1} flexDirection="column" alignItems="center" justifyContent="center" gap={1}>
              <text fg={theme.accent} attributes={TextAttributes.BOLD}>winch-tui</text>
              <text fg={theme.muted}>{`connecting to ${cfg().baseUrl}…`}</text>
              <text fg={theme.dim}>{`agent ${cfg().agent} · session ${cfg().session}`}</text>
            </box>
          </Show>
        }
      >
        <Header
          baseUrl={cfg().baseUrl}
          status={streamState().status}
          cursor={Math.max(Number(streamState().cursor ?? 0), Number(streamState().serverCursor ?? 0))}
          rightExtra={cfg().repo ? `repo ${cfg().repo}` : undefined}
        />
        <TopTabs currentView={nav().view} badges={tabBadgeMap()} onSelect={(view: string) => switchView(view)} />
        <box width="100%" height={banner() ? undefined : 0} flexShrink={0} paddingX={banner() ? 1 : 0} backgroundColor={banner() ? (banner()?.tone === "error" ? "#3a1519" : "#3a3015") : undefined} onMouseUp={() => setBanner(null)}>
          <Show when={banner()}>
            <text fg={banner()?.tone === "error" ? theme.danger : theme.warning} wrapMode="word">
              {`${banner()?.tone === "error" ? "×" : "!"} ${banner()?.text ?? ""}  · Esc dismiss`}
            </text>
          </Show>
        </box>
        <Switch>
          <Match when={nav().view === "queues"}>
            <QueuesView
              nav={nav()}
              snapshots={snapshots()}
              rows={rows()}
              tabState={currentTabState()}
              activeFilters={activeFilters()}
              selectedRow={selected()}
              loading={Boolean(loading().queues)}
              error={errors().queues}
              wide={wide()}
              overlay={Boolean(nav().overlay)}
              focus={nav().focus}
              width={width()}
              now={now()}
              onSelectRow={(key: string, index: number) => setNav((prev: any) => selectKey(prev, key, index))}
              onSelectSubTab={(id: string) => chooseSubTab(id)}
            />
          </Match>
          <Match when={nav().view === "backlog"}>
            <BacklogView
              nav={nav()}
              snapshots={snapshots()}
              rows={rows()}
              tabState={currentTabState()}
              activeFilters={activeFilters()}
              selectedRow={selected()}
              loading={Boolean(loading().backlog)}
              error={errors().backlog}
              wide={wide()}
              overlay={Boolean(nav().overlay)}
              focus={nav().focus}
              width={width()}
              now={now()}
              onSelectRow={(key: string, index: number) => setNav((prev: any) => selectKey(prev, key, index))}
              onJumpItem={(item: any) => jumpToItem(item, { openDetail: false })}
            />
          </Match>
          <Match when={nav().view === "dispatch"}>
            <DispatchView
              nav={nav()}
              snapshots={snapshots()}
              rows={rows()}
              tabState={currentTabState()}
              activeFilters={activeFilters()}
              selectedRow={selected()}
              loading={Boolean(loading().dispatch)}
              error={errors().dispatch}
              wide={wide()}
              overlay={Boolean(nav().overlay)}
              focus={nav().focus}
              width={width()}
              now={now()}
              onSelectRow={(key: string, index: number) => setNav((prev: any) => selectKey(prev, key, index))}
              onSelectSubTab={(id: string) => chooseSubTab(id)}
            />
          </Match>
          <Match when={nav().view === "activity"}>
            <ActivityView
              nav={nav()}
              snapshots={snapshots()}
              rows={rows()}
              tabState={currentTabState()}
              activeFilters={activeFilters()}
              selectedRow={selected()}
              loading={Boolean(loading().activity)}
              error={errors().activity}
              wide={wide()}
              overlay={Boolean(nav().overlay)}
              focus={nav().focus}
              width={width()}
              now={now()}
              onSelectRow={(key: string, index: number) => setNav((prev: any) => selectKey(prev, key, index))}
              onSelectSubTab={(id: string) => chooseSubTab(id)}
            />
          </Match>
          <Match when={nav().view === "events"}>
            <EventsView
              nav={nav()}
              snapshots={snapshots()}
              rows={rows()}
              tabState={currentTabState()}
              activeFilters={activeFilters()}
              selectedRow={selected()}
              loading={Boolean(loading().events)}
              error={errors().events}
              wide={wide()}
              overlay={Boolean(nav().overlay)}
              focus={nav().focus}
              width={width()}
              now={now()}
              onSelectRow={(key: string, index: number) => setNav((prev: any) => selectKey(prev, key, index))}
              onFollowChange={(follow: boolean) => setNav((prev: any) => setEventsFollow(prev, follow))}
            />
          </Match>
        </Switch>
        <Footer hints={footerHints()} />
        <ToastHost
          visible={toastSnap().visible}
          pendingCount={toastSnap().pending?.length ?? 0}
          onDismiss={(id: number) => {
            toasts.dismiss(id);
            syncToasts();
          }}
        />
        <Show when={topModal()}>
          <Switch>
            <Match when={topModal()?.kind === "palette"}>
              <CommandPalette
                query={topModal()?.query ?? ""}
                onQueryInput={updatePaletteQuery}
                entries={paletteEntries()}
                selectedIndex={paletteSelectedIndex()}
                loading={Boolean(topModal()?.search?.loading)}
                errorText={topModal()?.search?.error ? shortError(topModal()?.search?.error) : null}
                onRowClick={(entry: any, idx: number) => {
                  if (!entry.disabled) runPaletteEntry(entry, idx);
                }}
              />
            </Match>
            <Match when={topModal()?.kind === "help"}>
              <DialogHelp />
            </Match>
            <Match when={topModal()?.kind === "filter"}>
              <DialogPrompt
                title={`Filter ${currentViewLabel()}`}
                subtitle={topModal()?.subtitle}
                size="medium"
                fields={topModal()?.fields ?? []}
                focusIndex={topModal()?.focusIndex ?? 0}
                onInput={(name: string, value: string) => {
                  updateTopModal((m: any) => ({
                    ...m,
                    fields: (m.fields ?? []).map((f: any) => (f.name === name ? { ...f, value } : f)),
                  }));
                }}
                infoLines={nav().view === "events" ? ["kind uses prefix match (* suffix optional); other fields are substring matches."] : undefined}
                pending={false}
                confirmLabel="Apply"
              />
            </Match>
            <Match when={topModal()?.kind === "choice"}>
              <ChoiceDialog
                title={topModal()?.title ?? ""}
                subtitle={topModal()?.subtitle}
                entries={topModal()?.entries ?? []}
                selectedIndex={topModal()?.selectedIndex ?? 0}
                onSelect={(entry: any, idx: number) => {
                  if (topModal()?.title === "Filter by epic") chooseEpic(entry);
                  else updateTopModal((m: any) => ({ ...m, selectedIndex: idx }));
                }}
              />
            </Match>
            <Match when={topModal()?.kind === "eventDetail"}>
              <EventDetailDialog
                event={topModal()?.event}
                links={topModal()?.links ?? []}
                selectedLink={topModal()?.selectedLink ?? 0}
                onSelectLink={(idx: number) => updateTopModal((m: any) => ({ ...m, selectedLink: idx }))}
                onJumpLink={(link: any) => {
                  popModal();
                  jumpToItem(link, { openDetail: true });
                }}
              />
            </Match>
            <Match when={topModal()?.kind === "action"}>
              <ActionModal modal={topModal()?.descriptor} onInput={onActionFieldInput} />
            </Match>
          </Switch>
        </Show>
      </Show>
    </box>
  );
}

export default App;
