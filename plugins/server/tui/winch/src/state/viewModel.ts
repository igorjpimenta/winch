import { SUBTABS, STATUS_FILTERS, currentSubTab, currentTabKey, tabStateFor, selectKey } from "./navigation.ts";

const TERMINAL = new Set(["done", "cancelled"]);

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function matchText(haystack, needle) {
  const q = String(needle ?? "").trim().toLowerCase();
  if (!q) return true;
  const raw = (Array.isArray(haystack) ? haystack : [haystack]).filter((v) => v != null).join(" ").toLowerCase();
  return q.split(/\s+/).every((part) => raw.includes(part));
}

export function landingSubTab(queues) {
  return Number(queues?.hitlTotal ?? 0) > 0 ? "hitl" : "ready";
}

export function rowsForQueues(snapshot, subTab) {
  if (!snapshot) return [];
  if (subTab === "hitl") {
    return asArray(snapshot.hitl).map((row) => ({
      key: row.id,
      id: row.id,
      taskId: row.taskId ?? row.id,
      kind: "task",
      title: row.title,
      status: row.status,
      priority: row.priority,
      size: row.size,
      ownerTeam: row.ownerTeam,
      executionKind: row.executionKind,
      gateType: row.gateType,
      waitKind: row.waitKind,
      blockedAt: row.blockedAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      assigneeAgent: row.assigneeAgent ?? row.assigned ?? null,
      assigneeHarness: row.assigneeHarness ?? null,
      tags: asArray(row.tags),
      capabilities: asArray(row.capabilities),
      attemptCount: row.attemptCount ?? 0,
      storyId: row.storyId ?? null,
      storyTitle: row.storyTitle ?? null,
      epicId: row.epicId ?? null,
      epicTitle: row.epicTitle ?? null,
      artifacts: asArray(row.artifacts),
      parents: asArray(row.parents),
      raw: row,
      searchText: [
        row.id, row.title, row.status, row.assigneeAgent, row.assigneeHarness,
        asArray(row.tags).join(" "), asArray(row.capabilities).join(" "), row.storyTitle, row.epicTitle,
        asArray(row.parents).map((p) => `${p.id} ${p.title}`).join(" "),
        asArray(row.artifacts).map((a) => `${a.label ?? ""} ${a.uri ?? ""}`).join(" "),
      ].join(" "),
    }));
  }
  return asArray(snapshot.ready).map((row, index) => ({
    key: row.id,
    id: row.id,
    taskId: row.taskId ?? row.id,
    kind: "task",
    title: row.title,
    status: row.status,
    priority: row.priority,
    size: row.size,
    ownerTeam: row.ownerTeam,
    executionKind: row.executionKind,
    gateType: row.gateType,
    waitKind: row.waitKind,
    blockedAt: row.blockedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    assigneeAgent: row.assigneeAgent ?? row.assigned ?? null,
    assigneeHarness: row.assigneeHarness ?? null,
    tags: asArray(row.tags),
    capabilities: asArray(row.capabilities),
    attemptCount: row.attemptCount ?? 0,
    rank: row.rank ?? index + 1,
    storyId: row.storyId ?? null,
    storyTitle: row.storyTitle ?? null,
    storyPriority: row.storyPriority ?? null,
    storyStatus: row.storyStatus ?? null,
    epicId: row.epicId ?? null,
    epicTitle: row.epicTitle ?? null,
    epicPriority: row.epicPriority ?? null,
    epicStatus: row.epicStatus ?? null,
    artifacts: asArray(row.artifacts),
    parents: asArray(row.parents),
    raw: row,
    searchText: [
      row.id, row.title, row.status, row.assigneeAgent, row.assigneeHarness,
      asArray(row.tags).join(" "), asArray(row.capabilities).join(" "), row.storyTitle, row.epicTitle,
    ].join(" "),
  }));
}

function filtersFor(view, subTab, snapshots, tabState) {
  const key = `${view}:${subTab}`;
  const out = [];
  const filter = tabState?.filter ?? "";
  const statusFilter = tabState?.statusFilter ?? "all";
  if (view === "queues") {
    if (subTab === "hitl") out.push({ field: "statusFilter", label: "status", value: statusFilter, options: STATUS_FILTERS.queues?.hitl });
    else out.push({ field: "statusFilter", label: "status", value: statusFilter, options: STATUS_FILTERS.queues?.ready });
  } else if (view === "backlog") {
    out.push({ field: "statusFilter", label: "status", value: statusFilter, options: STATUS_FILTERS.backlog });
    if (tabState?.epicId) out.push({ field: "epicId", label: "epic", value: tabState.epicId, options: null });
    if (tabState?.showTerminal) out.push({ field: "terminal", label: "terminal", value: "shown", options: null });
  } else if (view === "dispatch") {
    out.push({ field: "statusFilter", label: "state", value: statusFilter, options: STATUS_FILTERS.dispatch?.[subTab] });
  } else if (view === "activity") {
    out.push({ field: "statusFilter", label: "status", value: statusFilter, options: STATUS_FILTERS.activity?.[subTab] });
  } else if (view === "events") {
    for (const [field, label] of [["kindFilter", "kind"], ["itemFilter", "item"], ["actorFilter", "actor"]]) {
      const val = String(tabState?.[field] ?? "").trim();
      if (val) out.push({ field, label, value: val, options: null });
    }
  }
  if (String(filter).trim()) out.push({ field: "filter", label: "text", value: String(filter).trim(), options: null });
  const active = out.filter((f) => f.value && f.value !== "all");
  return { filter, statusFilter, active, key };
}

function applyCommonFilters(rows, statusField, tabState, snapshots, view, subTab) {
  const { filter, statusFilter, active } = filtersFor(view, subTab, snapshots, tabState);
  return {
    active,
    rows: rows.filter((row) => {
      if (!matchText(row.searchText ?? row.title ?? "", filter)) return false;
      if (statusFilter && statusFilter !== "all" && row[statusField] !== statusFilter) return false;
      return true;
    }),
  };
}

function buildBacklogRows(snapshot, tabState) {
  const epics = asArray(snapshot?.epics);
  const filter = String(tabState?.filter ?? "").trim();
  const hasFilter = Boolean(filter);
  const statusFilter = tabState?.statusFilter ?? "all";
  const showTerminal = Boolean(tabState?.showTerminal);
  const collapsed = new Set(asArray(tabState?.collapsed));
  const epicId = tabState?.epicId ?? null;
  const rows: any[] = [];
  const nodeText = (node) => [
    node.id, node.kind, node.title, node.status,
    node.assigneeAgent, node.assigneeHarness, asArray(node.tags).join(" "), asArray(node.capabilities).join(" "),
  ].join(" ");
  const selfMatches = (node) => (hasFilter ? matchText(nodeText(node), filter) : false);
  const statusMatches = (status) => {
    if (!statusFilter || statusFilter === "all") return true;
    if (statusFilter === "active") return !TERMINAL.has(status);
    return status === statusFilter;
  };
  const terminalHidden = (status) => !showTerminal && TERMINAL.has(status) && !hasFilter;
  const makeRow = (node, kind, depth, epic, story, hasChildren, folded) => ({
    key: node.id,
    id: node.id,
    kind: node.kind ?? kind,
    title: node.title,
    depth,
    status: node.status,
    priority: node.priority,
    assigneeAgent: node.assigneeAgent ?? node.assigned ?? null,
    assigneeHarness: node.assigneeHarness ?? null,
    tags: asArray(node.tags),
    capabilities: asArray(node.capabilities),
    attemptCount: node.attemptCount ?? 0,
    gateType: node.gateType ?? null,
    waitKind: node.waitKind ?? null,
    blockedAt: node.blockedAt ?? null,
    parentId: kind === "epic" ? null : kind === "story" ? epic.id : (node.parentId ?? (story ? story.id : null)),
    storyId: kind === "story" ? node.id : (node.storyId ?? story?.id ?? null),
    epicId: epic?.id ?? node.epicId ?? null,
    hasChildren,
    folded,
    raw: node,
    searchText: nodeText(node),
  });

  function collectTask(task, depth, ancestorMatched, epic, story, out) {
    if (terminalHidden(task.status) && !selfMatches(task)) return false;
    const match = selfMatches(task);
    const matched = ancestorMatched || match;
    const kids = asArray(task.children).filter((c) => c?.kind === "task");
    const folded = collapsed.has(task.id) && !hasFilter;
    const nested: any[] = [];
    if (kids.length && !folded) {
      for (const kid of kids) collectTask(kid, depth + 1, matched, epic, story, nested);
    }
    const includeSelf = hasFilter
      ? (matched || nested.length > 0) && statusMatches(task.status)
      : statusMatches(task.status) || nested.length > 0;
    if (!includeSelf) return false;
    out.push(makeRow(task, "task", depth, epic, story, kids.length > 0, folded));
    out.push(...nested);
    return true;
  }

  for (const epic of epics) {
    if (epicId && epic.id !== epicId) continue;
    const epicMatch = selfMatches(epic);
    const body: any[] = [];
    const epicFolded = collapsed.has(epic.id) && !hasFilter;
    for (const story of (epicFolded ? [] : asArray(epic.stories))) {
      const storyMatch = selfMatches(story);
      const ancestorMatched = epicMatch || storyMatch;
      const tasks = asArray(story.tasks);
      const taskRows: any[] = [];
      if (!(collapsed.has(story.id) && !hasFilter)) {
        for (const task of tasks) collectTask(task, 2, ancestorMatched, epic, story, taskRows);
      }
      if (terminalHidden(story.status) && taskRows.length === 0 && !storyMatch) continue;
      const includeStory = hasFilter
        ? storyMatch || ancestorMatched || taskRows.length > 0
        : statusMatches(story.status) || taskRows.length > 0;
      if (!includeStory) continue;
      body.push(makeRow(story, "story", 1, epic, null, tasks.length > 0, collapsed.has(story.id) && !hasFilter));
      body.push(...taskRows);
    }
    if (terminalHidden(epic.status) && body.length === 0 && !epicMatch) continue;
    const includeEpic = hasFilter
      ? epicMatch || body.length > 0
      : statusMatches(epic.status) || body.length > 0;
    if (!includeEpic) continue;
    rows.push(makeRow(epic, "epic", 0, epic, null, asArray(epic.stories).length > 0, collapsed.has(epic.id) && !hasFilter));
    rows.push(...body);
  }
  return rows;
}

export function rowsForBacklog(snapshot, tabState) {
  return buildBacklogRows(snapshot, tabState);
}

export function rowsForDispatch(snapshot, subTab) {
  if (!snapshot) return [];
  if (subTab === "endpoints") {
    return asArray(snapshot.webhooks).map((w) => {
      let hostPath = "";
      try {
        const u = new URL(w.url);
        hostPath = `${u.host}${u.pathname}`;
      } catch {
        hostPath = w.url;
      }
      return {
        key: w.id,
        id: w.id,
        topic: w.topic,
        topicId: `${w.topic}/${w.id}`,
        harness: w.harness ?? null,
        executorId: w.executorId ?? null,
        state: w.state,
        status: w.state,
        url: w.url,
        hostPath,
        timeoutMs: w.timeoutMs ?? null,
        failureCount: w.failureCount ?? 0,
        lastError: w.lastError ?? null,
        lastSeenAt: w.lastSeenAt ?? null,
        leaseUntil: w.leaseUntil ?? null,
        managed: Boolean(w.managed),
        generation: w.generation ?? 0,
        disabledAt: w.disabledAt ?? null,
        bearerSet: Boolean(w.bearerSet),
        raw: w,
        searchText: [w.topic, w.id, w.harness, w.executorId, w.url, w.state, w.lastError].join(" "),
      };
    });
  }
  if (subTab === "deliveries") {
    return asArray(snapshot.deliveries).map((d) => ({
      key: d.id,
      id: d.id,
      status: d.status,
      admissionId: d.admissionId,
      attemptNo: d.attemptNo,
      eventId: d.eventId,
      consumerId: d.consumerId,
      attempts: d.attempts,
      nextAt: d.nextAt,
      lastStatus: d.lastStatus,
      lastError: d.lastError,
      deliveredAt: d.deliveredAt,
      settledAt: d.settledAt,
      deadAt: d.deadAt,
      createdAt: d.createdAt,
      updatedAt: d.updatedAt,
      raw: d,
      searchText: [d.id, d.status, d.consumerId, d.admissionId, d.eventId, d.lastError].join(" "),
    }));
  }
  return asArray(snapshot.admissions).map((a) => ({
    key: a.id,
    id: a.id,
    status: a.status,
    kind: a.kind,
    itemId: a.itemId,
    itemTitle: a.itemTitle ?? null,
    harness: a.harness,
    agentId: a.agentId,
    eventId: a.eventId,
    offers: a.offers ?? 0,
    attemptNo: a.attemptNo,
    executorId: a.executorId,
    activeConsumerId: a.activeConsumerId,
    leaseUntil: a.leaseUntil,
    offeredAt: a.offeredAt,
    acceptedAt: a.acceptedAt,
    createdAt: a.createdAt,
    endedAt: a.endedAt,
    raw: a,
    searchText: [a.id, a.kind, a.status, a.itemId, a.itemTitle, a.harness, a.agentId, a.executorId].join(" "),
  }));
}

export function rowsForActivity(snapshot, subTab) {
  if (!snapshot) return [];
  if (subTab === "live") {
    return asArray(snapshot.liveAttempts).map((a) => ({
      key: a.id,
      id: a.id,
      status: a.status,
      itemId: a.itemId,
      itemTitle: a.itemTitle ?? null,
      itemKind: a.itemKind ?? null,
      attemptNo: a.attemptNo,
      harness: a.harness,
      agentId: a.agentId,
      sessionId: a.sessionId,
      externalSessionId: a.externalSessionId,
      claimedAt: a.claimedAt,
      heartbeatAt: a.heartbeatAt,
      leaseSeconds: a.leaseSeconds,
      expiresAt: a.expiresAt,
      gateType: a.gateType ?? a.gateRecord?.type ?? null,
      gateRecord: a.gateRecord ?? null,
      resultSummary: a.resultSummary ?? null,
      result: a.result ?? null,
      raw: a,
      searchText: [a.id, a.status, a.itemId, a.itemTitle, a.harness, a.agentId, a.externalSessionId].join(" "),
    }));
  }
  if (subTab === "attempts") {
    return asArray(snapshot.attempts).map((a) => ({
      ...a,
      key: a.id,
      status: a.status,
      raw: a,
      searchText: [a.id, a.status, a.itemId, a.itemTitle, a.harness, a.agentId, a.externalSessionId, a.resultSummary, a.gateType].join(" "),
    }));
  }
  return asArray(snapshot.usage).map((u) => ({
    ...u,
    key: String(u.id),
    status: u.source,
    raw: u,
    searchText: [
      u.id, u.itemId, u.itemKind, u.harness, u.agentId, u.externalSessionId, u.model, u.source, u.turnRef,
    ].join(" "),
  }));
}

export function eventSearchText(ev) {
  return [
    ev?.id, ev?.kind, ev?.item?.id, ev?.item?.title, ev?.item?.kind,
    ev?.fromStatus, ev?.toStatus, ev?.actor, ev?.note,
    ev?.task?.title, ev?.task?.story, ev?.task?.epic,
  ].join(" ");
}

export function rowsForEvents(events, tabState) {
  return asArray(events).map((ev) => ({
    key: String(ev.id),
    id: ev.id,
    kind: ev.kind,
    at: ev.at,
    itemId: ev.item?.id ?? null,
    itemKind: ev.item?.kind ?? null,
    itemTitle: ev.item?.title ?? null,
    fromStatus: ev.fromStatus ?? null,
    toStatus: ev.toStatus ?? null,
    actor: ev.actor ?? null,
    note: ev.note ?? null,
    storyId: ev.storyId ?? null,
    epicId: ev.epicId ?? null,
    unblocked: asArray(ev.unblocked),
    task: ev.task ?? null,
    raw: ev,
    searchText: eventSearchText(ev),
  })).filter((row) => {
    const kindFilter = String(tabState?.kindFilter ?? "").trim().toLowerCase();
    const itemFilter = String(tabState?.itemFilter ?? "").trim().toLowerCase();
    const actorFilter = String(tabState?.actorFilter ?? "").trim().toLowerCase();
    const text = String(tabState?.filter ?? "").trim().toLowerCase();
    if (kindFilter) {
      const prefix = kindFilter.endsWith("*") ? kindFilter.slice(0, -1) : kindFilter;
      if (!String(row.kind ?? "").toLowerCase().startsWith(prefix)) return false;
    }
    if (itemFilter && !`${row.itemId ?? ""} ${row.itemTitle ?? ""}`.toLowerCase().includes(itemFilter)) return false;
    if (actorFilter && !String(row.actor ?? "").toLowerCase().includes(actorFilter)) return false;
    if (text && !matchText(row.searchText, text)) return false;
    return true;
  });
}

export function buildRows(view, subTabOrSnapshots, maybeSnapshots, maybeTabState) {
  const subTab = subTabOrSnapshots;
  const snapshots = maybeSnapshots ?? {};
  const tabState = maybeTabState ?? {};
  if (view === "queues") {
    const rows = rowsForQueues(snapshots.queues, subTab);
    const { rows: filtered, active } = applyCommonFilters(rows, "status", tabState, snapshots, view, subTab);
    return { rows: filtered, allRows: rows, activeFilters: active };
  }
  if (view === "backlog") {
    const rows = rowsForBacklog(snapshots.backlog, tabState);
    const active = filtersFor(view, "main", snapshots, tabState).active;
    return { rows, allRows: rows, activeFilters: active };
  }
  if (view === "dispatch") {
    const rows = rowsForDispatch(snapshots.dispatch, subTab);
    const { rows: filtered, active } = applyCommonFilters(rows, "status", tabState, snapshots, view, subTab);
    return { rows: filtered, allRows: rows, activeFilters: active };
  }
  if (view === "activity") {
    const rows = rowsForActivity(snapshots.activity, subTab);
    const { rows: filtered, active } = applyCommonFilters(rows, "status", tabState, snapshots, view, subTab);
    let outRows = filtered;
    if (subTab === "live") {
      outRows = filtered.slice().sort((a, b) => (Number(a.expiresAt) || 0) - (Number(b.expiresAt) || 0));
    }
    return { rows: outRows, allRows: rows, activeFilters: active };
  }
  const rows = rowsForEvents(snapshots.eventsFeed, tabState);
  const active = filtersFor("events", "main", snapshots, tabState).active;
  return { rows, allRows: rows, activeFilters: active };
}

export function visibleRows(nav, snapshots) {
  const view = nav.view;
  const subTab = currentSubTab(nav) ?? "main";
  const tab = tabStateFor(nav);
  if (view === "backlog") return buildRows(view, "main", snapshots, tab).rows;
  if (view === "events") return buildRows(view, "main", snapshots, tab).rows;
  return buildRows(view, subTab, snapshots, tab).rows;
}

export function selectedRow(nav, snapshots) {
  const rows = visibleRows(nav, snapshots);
  if (!rows.length) return null;
  const tab = tabStateFor(nav);
  if (tab.selectionKey != null) {
    const byKey = rows.find((r) => r.key === tab.selectionKey);
    if (byKey) return byKey;
  }
  const idx = Math.min(Math.max(0, Number(tab.selectionIndex) || 0), rows.length - 1);
  return rows[idx] ?? null;
}

export function findBacklogItem(backlog, id) {
  if (!backlog || !id) return null;
  const checkTask = (task, depth, ancestors) => {
    if (!task) return null;
    if (task.id === id) return { item: task, depth, ancestors };
    for (const kid of asArray(task.children).filter((c) => c?.kind === "task")) {
      const found = checkTask(kid, depth + 1, [...ancestors, task]);
      if (found) return found;
    }
    return null;
  };
  for (const epic of asArray(backlog.epics)) {
    if (epic.id === id) return { item: epic, depth: 0, ancestors: [] };
    for (const story of asArray(epic.stories)) {
      if (story.id === id) return { item: story, depth: 1, ancestors: [epic] };
      for (const task of asArray(story.tasks)) {
        const found = checkTask(task, 2, [epic, story]);
        if (found) return found;
      }
    }
  }
  return null;
}

export function reconcileNavSelection(nav, snapshots) {
  const rows = visibleRows(nav, snapshots);
  const tabKey = currentTabKey(nav);
  const tab = tabStateFor(nav);
  if (!rows.length) {
    if (tab.selectionKey == null && tab.selectionIndex === 0) return { nav, vanished: false, vanishedKey: null, key: null, index: -1 };
    return {
      nav: selectKey(nav, null, 0, nav.view, tabKey),
      vanished: Boolean(tab.selectionKey),
      vanishedKey: tab.selectionKey ?? null,
      key: null,
      index: -1,
    };
  }
  const keys = rows.map((r) => r.key);
  let key = tab.selectionKey;
  let index = tab.selectionIndex;
  let vanished = false;
  let vanishedKey = null;
  let changed = false;
  if (key != null && keys.includes(key)) {
    const found = keys.indexOf(key);
    if (found !== index) changed = true;
    index = found;
  } else if (key == null) {
    index = nav.view === "events" ? keys.length - 1 : 0;
    key = keys[index];
    changed = true;
  } else {
    vanished = true;
    vanishedKey = key;
    const raw = Number.isInteger(index) ? index : 0;
    index = Math.min(Math.max(0, raw), keys.length - 1);
    key = keys[index];
    changed = true;
  }
  if (!changed) return { nav, vanished, vanishedKey, key, index };
  return { nav: selectKey(nav, key, index, nav.view, tabKey), vanished, vanishedKey, key, index };
}

export function selectionAfterRemoval(rows, currentKey) {
  if (!rows.length) return null;
  const idx = rows.findIndex((r) => r.key === currentKey);
  if (idx < 0) return rows[0]?.key ?? null;
  const next = rows[idx + 1] ?? rows[idx - 1] ?? null;
  return next ? next.key : null;
}

export function tabBadges({ queues, dispatch, activity, nav } = {}) {
  const ready = Number(queues?.readyTotal ?? 0);
  const hitl = Number(queues?.hitlTotal ?? 0);
  const queueTotal = ready + hitl;
  const suspect = Number(dispatch?.summary?.endpoints?.suspect ?? 0);
  const dead = Number(dispatch?.summary?.deliveries?.dead ?? 0);
  const alerts = suspect + dead;
  const live = asArray(activity?.liveAttempts).length || Number(activity?.liveAttempts?.length ?? 0);
  const unseen = Boolean(nav?.events?.unseen);
  return {
    queues: {
      ready, hitl, total: queueTotal,
      text: queueTotal === 0 ? "" : ready > 0 && hitl > 0 ? `${ready}+${hitl}` : String(queueTotal),
    },
    backlog: { text: "" },
    dispatch: { alerts, suspect, dead, text: alerts > 0 ? `!${alerts}` : "" },
    activity: { live, text: live > 0 ? String(live) : "" },
    events: { unseen, text: unseen ? "●" : "" },
  };
}

export function subTabCounts(view, snapshots, nav) {
  const counts = {};
  if (view === "queues") {
    counts.ready = Number(snapshots.queues?.readyTotal ?? 0);
    counts.hitl = Number(snapshots.queues?.hitlTotal ?? 0);
  } else if (view === "dispatch") {
    const s = snapshots.dispatch?.summary;
    counts.endpoints = s ? Object.values(s.endpoints ?? {}).reduce((a, b) => a + Number(b ?? 0), 0) : asArray(snapshots.dispatch?.webhooks).length;
    counts.deliveries = s ? Object.values(s.deliveries ?? {}).reduce((a, b) => a + Number(b ?? 0), 0) : asArray(snapshots.dispatch?.deliveries).length;
    counts.admissions = s ? Object.values(s.admissions ?? {}).reduce((a, b) => a + Number(b ?? 0), 0) : asArray(snapshots.dispatch?.admissions).length;
  } else if (view === "activity") {
    counts.live = asArray(snapshots.activity?.liveAttempts).length;
    counts.attempts = asArray(snapshots.activity?.attempts).length;
    counts.usage = asArray(snapshots.activity?.usage).length;
  }
  return counts;
}

export function subtabListFor(view, snapshots, nav) {
  const counts = subTabCounts(view, snapshots, nav);
  return (SUBTABS[view] ?? []).map((t) => ({
    ...t,
    count: counts[t.id] ?? 0,
    labelWithCount: counts[t.id] !== undefined ? `${t.label} ${counts[t.id]}` : t.label,
  }));
}

export function statusOptionsFor(view, subTab) {
  if (view === "queues") return STATUS_FILTERS.queues?.[subTab] ?? ["all"];
  if (view === "backlog") return STATUS_FILTERS.backlog;
  if (view === "dispatch") return STATUS_FILTERS.dispatch?.[subTab] ?? ["all"];
  if (view === "activity") return STATUS_FILTERS.activity?.[subTab] ?? ["all"];
  return ["all"];
}

export function actionDescriptors(nav, snapshots) {
  const view = nav.view;
  const subTab = currentSubTab(nav);
  const row = selectedRow(nav, snapshots);
  const dis = (reason) => ({ available: false, reason });
  const avail = (reason = null) => ({ available: true, reason });
  const descriptors = [];
  const add = (id, label, key, availability, target = row) => {
    descriptors.push({ id, label, key, ...availability, target });
  };

  if (view === "queues" && row) {
    const isHitl = subTab === "hitl";
    const humanRow = row.assigneeAgent === "human" || row.assigneeHarness === "human_in_the_loop";
    if (isHitl && row.status && !TERMINAL.has(row.status)) {
      add("hitl-resolve", "Resolve HITL", "r", humanRow ? avail() : dis("selected row is not human-assigned"));
    } else if (isHitl) {
      add("hitl-resolve", "Resolve HITL", "r", dis("selected HITL child is terminal"));
    } else {
      add("hitl-resolve", "Resolve HITL", "r", dis("select a HITL child in Queues › HITL"));
    }
    if (row.status === "blocked") add("resume", "Resume gate", "g", avail());
    else add("resume", "Resume gate", "g", dis("selected row is not blocked"));
    if (row.kind === "task" && row.status !== "in_progress") add("assign", "Assign / unassign", "a", avail());
    else if (row.status === "in_progress") add("assign", "Assign / unassign", "a", dis("in_progress tasks cannot be reassigned"));
    else add("assign", "Assign / unassign", "a", dis("select a task in Queues"));
    add("capability-verb", "Run capability verb", "c", avail());
  } else if (view === "backlog") {
    // Blocked gate tasks live in the backlog tree, not in the ready/HITL queues.
    const canResume = row?.kind === "task" && row.status === "blocked";
    add("hitl-resolve", "Resolve HITL", "r", dis("select a HITL child in Queues › HITL"), null);
    if (canResume) add("resume", "Resume gate", "g", avail());
    else {
      const reason = !row ? "no row selected" : row.kind !== "task" ? "select a blocked task in Backlog" : "selected task is not blocked";
      add("resume", "Resume gate", "g", dis(reason), null);
    }
    add("assign", "Assign / unassign", "a", dis("select a task in Queues"), null);
    add("capability-verb", "Run capability verb", "c", dis("select a row in Queues"), null);
  } else {
    const reason = view === "queues" ? "no row selected" : "select a task in Queues";
    add("hitl-resolve", "Resolve HITL", "r", dis(view === "queues" ? "no row selected" : "select a HITL child in Queues › HITL"), null);
    add("resume", "Resume gate", "g", dis(reason), null);
    add("assign", "Assign / unassign", "a", dis(view === "queues" ? "no row selected" : "select a task in Queues"), null);
    add("capability-verb", "Run capability verb", "c", dis(view === "queues" ? "no row selected" : "select a row in Queues"), null);
  }

  if (view === "dispatch" && subTab === "endpoints" && row) {
    add("webhook-test", "Test endpoint", "w", avail(), row.raw);
    add("webhook-revoke", "Revoke endpoint", "W", avail(), row.raw);
  } else {
    add("webhook-test", "Test endpoint", "w", dis("select an endpoint in Dispatch › Endpoints"), null);
    add("webhook-revoke", "Revoke endpoint", "W", dis("select an endpoint in Dispatch › Endpoints"), null);
  }
  return descriptors;
}

export function headerSummary({ snapshots, nav, streamState, baseUrl }) {
  const view = nav?.view ?? "queues";
  const subTab = nav ? currentSubTab(nav) : null;
  return {
    view,
    subTab,
    status: streamState?.status ?? "connecting",
    cursor: streamState?.cursor ?? 0,
  };
}
