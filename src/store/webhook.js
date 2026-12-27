// Webhook subscriptions, keyed by topic and stable id. A subscription is a
// lease owned by one live instance: a different instance may only take over
// after the current lease expires. Harness/executor are target metadata, not
// identity.

const DEFAULT_LEASE_MS = 90000;

export class StaleRegistrationError extends Error {
  constructor(current) {
    super(`subscription is leased by ${current?.instanceId ?? "another instance"}`);
    this.name = "StaleRegistrationError";
    this.code = "stale_instance";
    this.current = current ?? null;
  }
}

function required(value, name) {
  const s = typeof value === "string" ? value.trim() : "";
  if (!s) throw new Error(`webhook requires ${name}`);
  return s;
}

function optional(value, name) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string") throw new Error(`webhook ${name} must be a string`);
  const s = value.trim();
  return s || null;
}

function toWebhook(row) {
  if (!row) return null;
  return {
    topic: row.topic,
    id: row.id,
    harness: row.harness,
    executorId: row.executor_id,
    url: row.url,
    bearer: row.bearer,
    timeoutMs: row.timeout_ms,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastSeenAt: row.last_seen_at,
    instanceId: row.instance_id,
    generation: row.generation,
    state: row.state,
    failureCount: row.failure_count,
    lastError: row.last_error,
    disabledAt: row.disabled_at,
    leaseUntil: row.lease_until,
    managed: Boolean(row.managed),
  };
}

function upsertValidate({ topic, id, harness, executorId, instanceId, url, bearer, timeoutMs, leaseMs = DEFAULT_LEASE_MS, managed }) {
  const t = required(topic, "a topic");
  const i = required(id, "an id");
  const h = optional(harness, "harness");
  const e = optional(executorId, "executorId");
  const explicitInstance = optional(instanceId, "instanceId");
  const isManaged = managed === true || (explicitInstance !== null && explicitInstance !== undefined);
  const inst = explicitInstance ?? e ?? i;
  if (!Number.isInteger(leaseMs) || leaseMs <= 0) throw new Error("webhook leaseMs must be a positive integer");
  let u;
  try { u = new URL(url); } catch { throw new Error(`invalid webhook url: ${JSON.stringify(url)}`); }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error(`webhook url must be http(s): ${JSON.stringify(url)}`);
  }
  if (typeof bearer !== "string" || bearer === "") {
    throw new Error("webhook requires a bearer");
  }
  if (timeoutMs !== null && timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs <= 0)) {
    throw new Error(`webhook timeoutMs must be a positive integer, got ${JSON.stringify(timeoutMs)}`);
  }
  return { t, i, h, e, inst, isManaged, u, bearer, timeoutMs, leaseMs };
}

function checkStaleRegistration(v, existing, at) {
  if (v.isManaged && existing?.managed && existing.instanceId && existing.instanceId !== v.inst
      && existing.state !== "disabled" && (existing.leaseUntil ?? 0) > at) {
    throw new StaleRegistrationError(existing);
  }
  return existing
    ? existing.generation + (v.isManaged && existing.instanceId && existing.instanceId !== v.inst ? 1 : 0)
    : 0;
}

function writeWebhook(ctx, v, existing, opts, generation) {
  const { db } = ctx;
  const { at = ctx.now(), fresh = false } = opts;
  // A heartbeat refreshes the lease; it must not erase a failure or
  // re-enable a disabled endpoint. Only a fresh process start (or an
  // explicit CLI registration) resets the state.
  const state = fresh ? "active" : (existing?.state ?? "active");
  const failureCount = fresh ? 0 : (existing?.failureCount ?? 0);
  const lastError = fresh ? null : (existing?.lastError ?? null);
  const disabledAt = fresh ? null : (existing?.disabledAt ?? null);
  const managedValue = v.isManaged ? 1 : (existing?.managed ? 1 : 0);
  const instanceValue = v.isManaged ? v.inst : (existing?.instanceId ?? null);
  const leaseUntil = managedValue ? at + v.leaseMs : null;
  db.prepare(`
    INSERT INTO webhooks(topic, id, harness, executor_id, url, bearer, timeout_ms, created_at, updated_at, last_seen_at,
                         instance_id, generation, state, failure_count, last_error, disabled_at, lease_until, managed)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(topic, id) DO UPDATE SET harness=excluded.harness, executor_id=excluded.executor_id,
      url=excluded.url, bearer=excluded.bearer, timeout_ms=excluded.timeout_ms,
      updated_at=excluded.updated_at, last_seen_at=excluded.last_seen_at,
      instance_id=excluded.instance_id, generation=excluded.generation,
      state=excluded.state, failure_count=excluded.failure_count, last_error=excluded.last_error,
      disabled_at=excluded.disabled_at, lease_until=excluded.lease_until, managed=excluded.managed
  `).run(v.t, v.i, v.h, v.e, v.u.toString(), v.bearer, v.timeoutMs ?? null, at, at, at, instanceValue, generation,
    state, failureCount, lastError, disabledAt, leaseUntil, managedValue);
}

function webhookUpsert(ctx, opts) {
  const v = upsertValidate(opts);
  const { at = ctx.now() } = opts;
  const existing = webhookGet(ctx, { topic: v.t, id: v.i });
  const generation = checkStaleRegistration(v, existing, at);
  writeWebhook(ctx, v, existing, { ...opts, at }, generation);
  return webhookGet(ctx, { topic: v.t, id: v.i });
}

function webhookRemove(ctx, { topic, id }) {
  const r = ctx.db.prepare("DELETE FROM webhooks WHERE topic=? AND id=?").run(required(topic, "a topic"), required(id, "an id"));
  return r.changes > 0;
}

function webhookList(ctx, { topic = null, harness = null } = {}) {
  const clauses = [];
  const params = [];
  if (topic !== null && topic !== undefined) { clauses.push("topic=?"); params.push(required(topic, "a topic")); }
  if (harness !== null && harness !== undefined) { clauses.push("harness=?"); params.push(optional(harness, "harness")); }
  const where = clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "";
  return ctx.db.prepare(`SELECT * FROM webhooks${where} ORDER BY topic ASC, harness ASC, id ASC`)
    .all(...params).map(toWebhook);
}

function webhookForHarness(ctx, harness, { topic = "dispatch" } = {}) {
  return ctx.db.prepare(`
    SELECT * FROM webhooks
     WHERE topic=? AND (harness=? OR harness IS NULL) AND state != 'disabled'
     ORDER BY id ASC
  `).all(required(topic, "a topic"), required(harness, "a harness")).map(toWebhook);
}

function webhookRecordSuccess(ctx, { topic, id, at = ctx.now() }) {
  ctx.db.prepare(`
    UPDATE webhooks SET state='active', failure_count=0, last_error=NULL, disabled_at=NULL, last_seen_at=?, updated_at=?
     WHERE topic=? AND id=?
  `).run(at, at, required(topic, "a topic"), required(id, "an id"));
  return webhookGet(ctx, { topic, id });
}

function webhookRecordFailure(ctx, { topic, id, status = null, error = null, permanent = false, threshold = 4, at = ctx.now() }) {
  const row = webhookGet(ctx, { topic, id });
  if (!row) return null;
  const failures = row.failureCount + 1;
  const disable = permanent || failures >= threshold;
  ctx.db.prepare(`
    UPDATE webhooks
       SET state=?, failure_count=?, last_error=?, disabled_at=?, updated_at=?
     WHERE topic=? AND id=?
  `).run(disable ? "disabled" : "suspect", failures,
    String(error ?? (status === null || status === undefined ? "unreachable" : `HTTP ${status}`)),
    disable ? at : row.disabledAt, at, required(topic, "a topic"), required(id, "an id"));
  return webhookGet(ctx, { topic, id });
}

function webhookDisable(ctx, { topic, id, error = null, at = ctx.now() }) {
  ctx.db.prepare(`
    UPDATE webhooks SET state='disabled', last_error=?, disabled_at=?, updated_at=?
     WHERE topic=? AND id=?
  `).run(String(error ?? "disabled"), at, at, required(topic, "a topic"), required(id, "an id"));
  return webhookGet(ctx, { topic, id });
}

function webhookPrune(ctx, { topic, before = ctx.now() } = {}) {
  // Disabled rows are retained as audit evidence. Manual subscriptions have
  // no heartbeat and must not be swept just because traffic is quiet.
  return ctx.db.prepare("DELETE FROM webhooks WHERE topic=? AND managed=1 AND state != 'disabled' AND last_seen_at < ?")
    .run(required(topic, "a topic"), Number(before)).changes;
}

function webhookGet(ctx, { topic, id }) {
  const row = ctx.db.prepare("SELECT * FROM webhooks WHERE topic=? AND id=?")
    .get(required(topic, "a topic"), required(id, "an id"));
  return toWebhook(row);
}

function webhookTopics(ctx) {
  return ctx.db.prepare("SELECT DISTINCT topic FROM webhooks ORDER BY topic ASC")
    .all().map((r) => r.topic);
}

function webhookHarnesses(ctx, { topic = null } = {}) {
  const rows = topic === null || topic === undefined
    ? ctx.db.prepare("SELECT DISTINCT harness FROM webhooks WHERE harness IS NOT NULL AND state != 'disabled' ORDER BY harness ASC").all()
    : ctx.db.prepare("SELECT DISTINCT harness FROM webhooks WHERE topic=? AND harness IS NOT NULL AND state != 'disabled' ORDER BY harness ASC")
      .all(required(topic, "a topic"));
  return rows.map((r) => r.harness);
}

export function createWebhookApi({ core }) {
  const ctx = { db: core.db, now: core.now };
  return {
    upsert: (opts = {}) => webhookUpsert(ctx, opts),
    remove: (opts) => webhookRemove(ctx, opts),
    list: (opts = {}) => webhookList(ctx, opts),
    forHarness: (harness, opts = {}) => webhookForHarness(ctx, harness, opts),
    recordSuccess: (opts = {}) => webhookRecordSuccess(ctx, opts),
    recordFailure: (opts = {}) => webhookRecordFailure(ctx, opts),
    disable: (opts = {}) => webhookDisable(ctx, opts),
    prune: (opts = {}) => webhookPrune(ctx, opts),
    get: (opts) => webhookGet(ctx, opts),
    topics: () => webhookTopics(ctx),
    harnesses: (opts = {}) => webhookHarnesses(ctx, opts),
  };
}
