import { fuzzyMatch } from "../core/fuzzy.ts";
import { VIEWS, SUBTABS, currentSubTab } from "./navigation.ts";
import { actionDescriptors, subTabCounts, tabBadges } from "./viewModel.ts";

export const PALETTE_GROUP_ORDER = ["Go to", "Act", "Do", "Recent"];

export function describeSnapshot(snapshot) {
  if (!snapshot) return "—";
  const label = VIEWS.find((v) => v.id === snapshot.view)?.label ?? snapshot.view;
  return snapshot.subTab ? `${label} › ${snapshot.subTab[0].toUpperCase()}${snapshot.subTab.slice(1)}` : label;
}

export function buildPaletteEntries({ nav, snapshots = {}, searchItems = [], historyBack = null, historyForward = null } = {}) {
  const entries = [];
  const badges = tabBadges({ queues: snapshots.queues, dispatch: snapshots.dispatch, activity: snapshots.activity, nav });
  const counts = {};
  for (const view of VIEWS) counts[view.id] = subTabCounts(view.id, snapshots, nav);
  for (const view of VIEWS) {
    const badge = badges[view.id]?.text;
    entries.push({
      id: `view:${view.id}`,
      group: "Go to",
      title: `${view.label}`,
      subtitle: `view${badge ? ` · ${badge}` : ""}`,
      shortcut: view.key,
      run: { type: "view", view: view.id },
    });
  }
  for (const view of VIEWS) {
    for (const sub of SUBTABS[view.id] ?? []) {
      const count = counts[view.id]?.[sub.id];
      entries.push({
        id: `subtab:${view.id}:${sub.id}`,
        group: "Go to",
        title: `${view.label} › ${sub.label}`,
        subtitle: `sub-tab${count !== undefined ? ` · ${count} item${count === 1 ? "" : "s"}` : ""}`,
        run: { type: "view", view: view.id, subTab: sub.id },
      });
    }
  }
  for (const item of searchItems ?? []) {
    entries.push({
      id: `item:${item.id}`,
      group: "Go to",
      title: item.title ?? item.id,
      subtitle: `${String(item.kind ?? "item").toUpperCase()} ${item.id} · ${item.status}${item.terminal ? " · terminal" : ""}`,
      run: { type: "item", item },
    });
  }
  for (const desc of actionDescriptors(nav, snapshots)) {
    entries.push({
      id: `action:${desc.id}`,
      group: "Act",
      title: desc.available ? `${desc.label} (selected)` : desc.label,
      subtitle: desc.available ? `action${desc.key ? ` · ${desc.key}` : ""}` : `unavailable · ${desc.reason}`,
      shortcut: desc.key,
      disabled: !desc.available,
      reason: desc.reason,
      run: desc.available ? { type: "action", action: desc.id, target: desc.target } : null,
    });
  }
  entries.push({
    id: "do:clear-filters",
    group: "Do",
    title: "Clear filters",
    subtitle: "reset the current list filters",
    shortcut: "x",
    run: { type: "clearFilters" },
  });
  entries.push({
    id: "do:reconnect",
    group: "Do",
    title: "Reconnect stream",
    subtitle: "refresh snapshots and reopen SSE",
    run: { type: "reconnect" },
  });
  entries.push({
    id: "do:help",
    group: "Do",
    title: "Open help",
    subtitle: "keyboard shortcuts grouped by layer",
    shortcut: "?",
    run: { type: "help" },
  });
  if (historyBack) {
    entries.push({
      id: "do:back",
      group: "Do",
      title: `Back to ${describeSnapshot(historyBack)}`,
      subtitle: "jump history · Alt+←",
      run: { type: "back" },
    });
  }
  if (historyForward) {
    entries.push({
      id: "do:forward",
      group: "Do",
      title: `Forward to ${describeSnapshot(historyForward)}`,
      subtitle: "jump history · Alt+→",
      run: { type: "forward" },
    });
  }
  for (const rec of nav?.recents ?? []) {
    entries.push({
      id: `recent:${rec.id}`,
      group: "Recent",
      title: rec.title || rec.id,
      subtitle: `${String(rec.kind ?? "item").toUpperCase()} ${rec.id}${rec.status ? ` · ${rec.status}` : ""}`,
      run: { type: "item", item: rec },
    });
  }
  return entries;
}

export function filterPaletteEntries(entries, query) {
  const q = String(query ?? "").trim();
  const matched = [];
  for (const entry of entries) {
    const haystack = [entry.title, entry.subtitle, entry.group, entry.shortcut].filter(Boolean).join(" ");
    const res = fuzzyMatch(q, haystack);
    if (!res) continue;
    // Prefer matches on the title when the query matches both title and subtitle.
    const titleMatch = fuzzyMatch(q, entry.title);
    const score = (titleMatch?.score ?? 0) + res.score * 0.25;
    matched.push({ ...entry, score });
  }
  matched.sort((a, b) => b.score - a.score);
  const groups = [];
  for (const groupTitle of PALETTE_GROUP_ORDER) {
    const items = matched.filter((e) => e.group === groupTitle);
    if (items.length) groups.push({ title: groupTitle, entries: items.map((e) => ({ ...e, disabled: Boolean(e.disabled), reason: e.reason ?? null })) });
  }
  return { groups, count: matched.length, total: entries.length };
}

export function flattenPaletteGroups(groups) {
  const flat = [];
  for (const group of groups) {
    for (const entry of group.entries) flat.push({ ...entry, group: group.title });
  }
  return flat;
}

export function createItemSearch({ searchFn, debounceMs = 150, minLength = 1, maxLength = 100, limit = 20, schedule = setTimeout, cancel = clearTimeout, onState = () => {} } = {}) {
  let timer = null;
  let controller = null;
  let seq = 0;
  let state = { query: "", loading: false, items: [], error: null };
  const emit = (patch = {}) => {
    state = { ...state, ...patch };
    onState({ ...state });
  };
  const abortInFlight = () => {
    if (controller) {
      try { controller.abort(); } catch { /* ignore */ }
      controller = null;
    }
  };
  const clearTimer = () => {
    if (timer !== null) {
      cancel(timer);
      timer = null;
    }
  };
  function update(rawQuery) {
    const query = String(rawQuery ?? "").trim();
    clearTimer();
    abortInFlight();
    seq += 1;
    const mySeq = seq;
    if (query.length < minLength || query.length > maxLength) {
      emit({ query, loading: false, items: [], error: null });
      return;
    }
    emit({ query, loading: true, error: null });
    timer = schedule(async () => {
      timer = null;
      if (mySeq !== seq) return;
      const ac = new AbortController();
      controller = ac;
      try {
        const res = await searchFn(query, limit, { signal: ac.signal });
        if (mySeq !== seq || ac.signal.aborted) return;
        controller = null;
        emit({ query, loading: false, items: Array.isArray(res?.items) ? res.items : [], error: null });
      } catch (err) {
        if (ac.signal.aborted || err?.code === "aborted") return;
        if (mySeq !== seq) return;
        controller = null;
        emit({ query, loading: false, items: [], error: err });
      }
    }, debounceMs);
  }
  function cancelAll() {
    clearTimer();
    abortInFlight();
    seq += 1;
    emit({ loading: false });
  }
  return {
    update,
    cancel: cancelAll,
    state: () => ({ ...state }),
  };
}
