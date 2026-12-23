import { readyTasks } from "../readiness.js";
import { isHitlChild } from "../hitl.js";
import { kindForEvent, toEventMessage } from "../dispatch/envelope.js";
import { operatorError } from "./errors.js";

const TERMINAL = new Set(["done", "cancelled"]);
const RECENT_EVENT_LIMIT = 10;
const WEBHOOK_STATES = ["active", "suspect", "disabled"];
const DELIVERY_STATUSES = ["pending", "delivering", "delivered", "dead", "cancelled"];
const ADMISSION_STATUSES = ["queued", "offered", "accepted", "active", "expired", "done", "cancelled"];

function parseJson(raw) {
  if (raw == null) return null;
  if (typeof raw === "object") return raw;
  try { return JSON.parse(raw); } catch { return null; }
}

function cursorOf(store) {
  return store.event.lastEventId();
}

function parsePositiveLimit(value, fallback, cap) {
  if (value == null) return fallback;
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(n) || n < 1) {
    throw operatorError(400, "invalid_args", `limit must be a positive integer, got ${JSON.stringify(value)}`);
  }
  return Math.min(n, cap);
}

function parseNonNegativeInt(value, fallback, name = "since") {
  if (value == null) return fallback;
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(n) || n < 0) {
    throw operatorError(400, "invalid_args", `${name} must be a non-negative integer, got ${JSON.stringify(value)}`);
  }
  return n;
}

function nodeMeta(row) {
  return {
    id: row.id,
    kind: row.kind,
    parentId: row.parent_id ?? null,
    childKey: row.child_key ?? null,
    title: row.title,
    description: row.description ?? null,
    acceptance: row.acceptance ?? null,
    status: row.status,
    priority: row.priority,
    size: row.size ?? null,
    ownerTeam: row.owner_team ?? null,
    createdBy: row.created_by ?? null,
    executionKind: row.execution_kind ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    closedAt: row.closed_at ?? null,
    assigneeAgent: row.assignee_agent ?? null,
    assigneeHarness: row.assignee_harness ?? null,
    assigned: row.assignee_agent ?? null,
    tags: row.tags ?? [],
    capabilities: row.capabilities ?? [],
    capabilitiesDeclared: row.capabilities_declared ?? [],
    gateType: row.gate_type ?? null,
    blockedAt: row.blocked_at ?? null,
    waitKind: row.wait_kind ?? null,
    resultSummary: row.result_summary ?? null,
    attemptCount: row.attempt_count ?? 0,
    claimedAt: row.claimed_at ?? null,
    claimExpiresAt: row.claim_expires_at ?? null,
    leaseSeconds: row.lease_seconds ?? null,
    lastHeartbeat: row.last_heartbeat ?? null,
    storyId: row.story_id ?? null,
    epicId: row.epic_id ?? null,
    state: row.state_json ?? null,
  };
}

function artifactView(a) {
  const out = {
    id: a.id,
    itemId: a.item_id,
    attemptId: a.attempt_id ?? null,
    kind: a.kind,
    uri: a.uri,
    sha256: a.sha256 ?? null,
    label: a.label ?? null,
    createdAt: a.created_at,
  };
  if (a.via) out.via = a.via;
  return out;
}

function eventSummary(row) {
  return {
    id: row.id,
    kind: kindForEvent(row),
    at: row.created_at,
    fromStatus: row.from_status ?? null,
    toStatus: row.to_status,
    actor: row.actor ?? null,
    note: row.note ?? null,
  };
}

function depsView(store, id) {
  const outgoing = store.dep.listOutgoing(id).map((edge) => {
    const item = store.item.get(edge.to_id, { includeDeleted: true });
    return {
      id: edge.to_id,
      kind: item?.kind ?? edge.to_kind ?? null,
      title: item?.title ?? null,
      status: item?.status ?? null,
      resolved: item ? TERMINAL.has(item.status) : false,
    };
  });
  const incoming = store.dep.listIncoming(id).map((edge) => {
    const item = store.item.get(edge.from_id, { includeDeleted: true });
    return {
      id: edge.from_id,
      kind: item?.kind ?? edge.from_kind ?? null,
      title: item?.title ?? null,
      status: item?.status ?? null,
    };
  });
  return { outgoing, incoming };
}

function recentEvents(store, itemId, limit = RECENT_EVENT_LIMIT) {
  return store.event.listFor(itemId).slice(-limit).reverse().map(eventSummary);
}

function fullNode(store, row, limit = RECENT_EVENT_LIMIT) {
  return {
    ...nodeMeta(row),
    deps: depsView(store, row.id),
    artifacts: store.artifact.listFor(row.id).map(artifactView),
    recentEvents: recentEvents(store, row.id, limit),
  };
}

export function collectHitlArtifacts(store, taskId) {
  const artifacts = [];
  const seen = new Set();
  const add = (a, via = null) => {
    if (!a || seen.has(a.uri)) return;
    seen.add(a.uri);
    const out = artifactView(a);
    if (via) out.via = via;
    artifacts.push(out);
  };
  for (const a of store.artifact.listFor(taskId)) add(a);
  for (const edge of store.dep.listIncoming(taskId)) {
    for (const a of store.artifact.listFor(edge.from_id)) add(a, edge.from_id);
  }
  return artifacts;
}

export function collectHitlParents(store, taskId) {
  return store.dep.listIncoming(taskId)
    .map((e) => store.task.get(e.from_id))
    .filter(Boolean)
    .map((p) => ({ id: p.id, title: p.title, status: p.status }));
}

function hitlCliRow(store, task) {
  const artifacts = [];
  const seen = new Set();
  const push = (a, via) => {
    if (!a || seen.has(a.uri)) return;
    seen.add(a.uri);
    const item = { kind: a.kind, uri: a.uri, label: a.label ?? null };
    if (via) item.via = via;
    artifacts.push(item);
  };
  for (const a of store.artifact.listFor(task.id)) push(a);
  for (const edge of store.dep.listIncoming(task.id)) {
    for (const a of store.artifact.listFor(edge.from_id)) push(a, edge.from_id);
  }
  const parents = store.dep.listIncoming(task.id)
    .map((e) => store.task.get(e.from_id))
    .filter(Boolean)
    .map((p) => ({ id: p.id, title: p.title, status: p.status }));
  return {
    taskId: task.id,
    title: task.title,
    status: task.status,
    acceptance: task.acceptance ?? null,
    artifacts,
    parents,
  };
}

export function listHitl(store, { status = null } = {}) {
  return store.item.list({ kind: "task" })
    .filter((t) => isHitlChild(t))
    .filter((t) => (status ? t.status === status : !TERMINAL.has(t.status)))
    .map((t) => hitlCliRow(store, t));
}

export function buildBacklog(store, { epicId = null, recentEventLimit = RECENT_EVENT_LIMIT } = {}) {
  const eventLimit = Number.isInteger(recentEventLimit) && recentEventLimit >= 0 ? recentEventLimit : RECENT_EVENT_LIMIT;
  let epics;
  if (epicId != null) {
    const epic = store.epic.get(String(epicId));
    if (!epic) throw operatorError(404, "not_found", `epic not found: ${epicId}`);
    epics = [epic];
  } else {
    epics = store.epic.list();
  }
  const taskNode = (row) => ({
    ...fullNode(store, row, eventLimit),
    children: store.item.children(row.id)
      .filter((c) => c.kind === "task")
      .map(taskNode),
  });
  return {
    cursor: cursorOf(store),
    epics: epics.map((epic) => ({
      ...fullNode(store, epic, eventLimit),
      stories: store.story.list({ epicId: epic.id }).map((story) => ({
        ...fullNode(store, story, eventLimit),
        tasks: store.item.children(story.id)
          .filter((c) => c.kind === "task")
          .map(taskNode),
      })),
    })),
  };
}

export function buildQueues(store, { limit = null } = {}) {
  const maxLimit = parsePositiveLimit(limit, 20, 200);
  // Operator queues are not an agent capability offer; tagged ready tasks belong here too.
  const readyAll = readyTasks(store, { ignoreCapabilities: true });
  const ready = readyAll.slice(0, maxLimit).map((entry, index) => ({
    ...nodeMeta(entry.task),
    taskId: entry.task.id,
    rank: index + 1,
    assigned: entry.task.assignee_agent ?? null,
    storyId: entry.story.id,
    storyTitle: entry.story.title,
    storyPriority: entry.story.priority,
    storyStatus: entry.story.status,
    epicId: entry.epic.id,
    epicTitle: entry.epic.title,
    epicPriority: entry.epic.priority,
    epicStatus: entry.epic.status,
  }));
  const hitlAll = store.item.list({ kind: "task" })
    .filter((t) => isHitlChild(t) && !TERMINAL.has(t.status));
  const hitl = hitlAll.map((task) => ({
    ...nodeMeta(task),
    taskId: task.id,
    artifacts: collectHitlArtifacts(store, task.id),
    parents: collectHitlParents(store, task.id),
  }));
  return {
    cursor: cursorOf(store),
    limit: maxLimit,
    readyTotal: readyAll.length,
    hitlTotal: hitlAll.length,
    ready,
    hitl,
  };
}

function groupCounts(rows, key, keys) {
  const out = Object.fromEntries(keys.map((k) => [k, 0]));
  for (const r of rows) {
    const k = r[key];
    if (Object.hasOwn(out, k)) out[k] += 1;
  }
  return out;
}

function webhookView(row) {
  const { bearer, ...rest } = row;
  return { ...rest, bearerSet: Boolean(bearer) };
}

function deliveryView(r) {
  return {
    id: r.id,
    admissionId: r.admission_id,
    attemptNo: r.attempt_no,
    eventId: r.event_id ?? null,
    consumerId: r.consumer_id,
    status: r.status,
    attempts: r.attempts,
    nextAt: r.next_at,
    lastStatus: r.last_status ?? null,
    lastError: r.last_error ?? null,
    deliveredAt: r.delivered_at ?? null,
    settledAt: r.settled_at ?? null,
    deadAt: r.dead_at ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function admissionView(store, r) {
  const q = store.admission.get(r.id);
  return {
    id: r.id,
    kind: r.kind,
    itemId: r.item_id,
    itemTitle: r.item_title ?? null,
    harness: r.harness,
    agentId: r.agent_id,
    status: r.status,
    eventId: r.event_id ?? null,
    createdAt: r.created_at,
    endedAt: r.ended_at ?? null,
    offers: q?.offers ?? 0,
    attemptNo: q?.attempt_no ?? null,
    executorId: q?.executor_id ?? null,
    activeConsumerId: q?.active_consumer_id ?? null,
    leaseEpoch: q?.lease_epoch ?? 0,
    leaseUntil: q?.lease_until ?? null,
    offeredAt: q?.offered_at ?? null,
    acceptedAt: q?.accepted_at ?? null,
  };
}

export function buildDispatch(store, { deliveryLimit = null } = {}) {
  const limit = parsePositiveLimit(deliveryLimit, 100, 500);
  const webhookRows = store.db.prepare("SELECT state FROM webhooks").all();
  const deliveryRows = store.db.prepare("SELECT status FROM webhook_deliveries").all();
  const admissionRows = store.db.prepare("SELECT status FROM admission_queue").all();
  const summary = {
    endpoints: groupCounts(webhookRows, "state", WEBHOOK_STATES),
    deliveries: groupCounts(deliveryRows, "status", DELIVERY_STATUSES),
    admissions: groupCounts(admissionRows, "status", ADMISSION_STATUSES),
  };
  const webhooks = store.webhook.list().map(webhookView);
  const deliveries = store.delivery.list({ limit }).map(deliveryView);
  const admissions = store.db.prepare(`
    SELECT q.*, i.title AS item_title
      FROM admission_queue q JOIN items i ON i.id=q.item_id
     ORDER BY q.created_at DESC, q.id DESC
  `).all().map((r) => admissionView(store, r));
  return {
    cursor: cursorOf(store),
    summary,
    webhooks,
    deliveries,
    admissions,
  };
}

function attemptView(r) {
  const result = parseJson(r.result_json);
  const gateRecord = parseJson(r.gate_record_json);
  const expiresAt = r.expires_at ?? ((r.heartbeat_at ?? r.claimed_at) + r.lease_seconds * 1000);
  return {
    id: r.id,
    itemId: r.item_id,
    itemTitle: r.item_title ?? null,
    itemKind: r.item_kind ?? null,
    attemptNo: r.attempt_no,
    status: r.status,
    sessionId: r.session_id,
    harness: r.harness ?? null,
    agentId: r.agent_id ?? null,
    externalSessionId: r.external_session_id ?? null,
    consumerId: r.consumer_id ?? null,
    ownerInstance: r.owner_instance ?? null,
    leaseEpoch: r.lease_epoch ?? 0,
    claimedAt: r.claimed_at,
    heartbeatAt: r.heartbeat_at ?? null,
    leaseSeconds: r.lease_seconds,
    expiresAt,
    endedAt: r.ended_at ?? null,
    result,
    resultSummary: r.result_summary ?? result?.summary ?? null,
    errorType: r.error_type ?? null,
    gateRecord,
    gateType: r.gate_type ?? gateRecord?.type ?? null,
  };
}

function sessionView(s) {
  return {
    id: s.id,
    itemId: s.item_id,
    harness: s.harness,
    agentId: s.agent_id,
    externalSessionId: s.external_session_id,
    sessionKey: s.session_key ?? `${s.harness}:${s.agent_id}:${s.external_session_id}`,
    kind: s.kind,
    parentSessionId: s.parent_session_id ?? null,
    createdAt: s.created_at,
    endedAt: s.ended_at ?? null,
    deletedAt: s.deleted_at ?? null,
  };
}

export function buildActivity(store, { usageLimit = null, attemptLimit = null } = {}) {
  const usageCap = parsePositiveLimit(usageLimit, 200, 1000);
  const attemptCap = parsePositiveLimit(attemptLimit, 200, 1000);
  const attemptSelect = `
    SELECT a.*, ws.harness, ws.agent_id, ws.external_session_id,
           i.title AS item_title, i.kind AS item_kind,
           COALESCE(a.heartbeat_at, a.claimed_at) + a.lease_seconds * 1000 AS expires_at
      FROM attempts a
      JOIN work_sessions ws ON ws.id=a.session_id
      JOIN items i ON i.id=a.item_id
  `;
  const liveAttempts = store.db.prepare(
    `${attemptSelect} WHERE a.ended_at IS NULL ORDER BY expires_at ASC, a.id ASC`
  ).all().map(attemptView);
  const attempts = store.db.prepare(
    `${attemptSelect} ORDER BY a.claimed_at DESC, a.id DESC LIMIT ?`
  ).all(attemptCap).map(attemptView);
  const sessions = store.db.prepare(
    "SELECT * FROM work_sessions ORDER BY created_at DESC, id DESC LIMIT 500"
  ).all().map(sessionView);
  const usage = store.usage.list().slice(0, usageCap);
  const us = store.usage.summary();
  const usageSummary = {
    calls: Number(us.calls ?? 0),
    tokensIn: Number(us.tokens_in ?? 0),
    tokensOut: Number(us.tokens_out ?? 0),
    cacheRead: Number(us.cache_read ?? 0),
    costUsd: Number(us.cost_usd ?? 0),
    toolCalls: Number(us.tool_calls ?? 0),
  };
  return {
    cursor: cursorOf(store),
    liveAttempts,
    attempts,
    sessions,
    usage,
    usageSummary,
  };
}

export function searchItems(store, { q = null, limit = null } = {}) {
  if (typeof q !== "string") {
    throw operatorError(400, "invalid_args", "q is required and must be a string");
  }
  const query = q.trim();
  if (query.length < 1 || query.length > 100) {
    throw operatorError(400, "invalid_args", "q must be 1-100 characters");
  }
  const lim = limit == null ? 20 : (typeof limit === "number" ? limit : Number(limit));
  if (!Number.isInteger(lim) || lim < 1 || lim > 50) {
    throw operatorError(400, "invalid_args", "limit must be an integer between 1 and 50");
  }
  const rows = store.db.prepare(`
    SELECT i.id, i.kind, i.parent_id, i.title, i.priority, i.created_at,
           i.execution_kind, s.status, s.assignee_agent, s.assignee_harness,
           s.updated_at, s.closed_at, s.deleted_at
      FROM items i JOIN item_state s ON s.item_id=i.id
     WHERE s.deleted_at IS NULL
       AND (instr(lower(i.id), lower(?)) > 0 OR instr(lower(i.title), lower(?)) > 0)
     ORDER BY CASE WHEN s.status IN ('done','cancelled') THEN 1 ELSE 0 END ASC,
              s.updated_at DESC, i.created_at DESC, i.id ASC
     LIMIT ?
  `).all(query, query, lim);
  const items = rows.map((r) => {
    const ancestors = store.item.get(r.id);
    return {
      id: r.id,
      kind: r.kind,
      parentId: r.parent_id ?? null,
      title: r.title,
      status: r.status,
      priority: r.priority,
      assigneeAgent: r.assignee_agent ?? null,
      assigneeHarness: r.assignee_harness ?? null,
      capabilities: ancestors?.capabilities ?? [],
      executionKind: r.execution_kind ?? null,
      terminal: TERMINAL.has(r.status),
      storyId: ancestors?.story_id ?? null,
      epicId: ancestors?.epic_id ?? null,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  });
  return {
    cursor: cursorOf(store),
    query,
    limit: lim,
    items,
  };
}

export function buildEvents(store, { since = null, limit = null } = {}) {
  const sinceId = parseNonNegativeInt(since, 0, "since");
  const lim = parsePositiveLimit(limit, 200, 1000);
  const rows = store.event.since(sinceId, lim);
  return {
    cursor: cursorOf(store),
    events: rows.map((row) => toEventMessage(store, row, { includeArtifacts: true })),
  };
}

export function buildCapabilities(store) {
  const modules = store.capability.modules ?? {};
  const capabilities = Object.entries(modules)
    .map(([name, module]) => {
      const meta = module?.meta ?? {};
      const verbs = Object.entries(meta.verbs ?? {})
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([verb, verbMeta]) => ({
          verb,
          class: verbMeta?.class ?? null,
          network: Boolean(verbMeta?.network),
          summary: verbMeta?.summary ?? null,
          args: verbMeta?.args ?? null,
        }));
      return {
        name,
        enabled: store.capability.enabled(name),
        appliesTo: meta.kinds ?? [],
        summary: meta.summary ?? null,
        verbs,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
  return { cursor: cursorOf(store), capabilities };
}
