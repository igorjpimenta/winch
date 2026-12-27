import crypto from "node:crypto";
import { parseArgs } from "node:util";
import { startDispatchServer } from "../dispatch/server.js";
import {
  fail,
  loadConfig,
  makeLogger,
  manualExecutorId,
  runLongLivedServer,
} from "./runtime.js";

const WEBHOOK_VERBS = ["serve", "bearer", "register", "list", "deliveries", "revoke", "test"];
const WEBHOOK_USAGE = "usage: winch webhook (serve|bearer|register|list|deliveries|revoke|test) …";

const WEBHOOK_OPTIONS = {
  harness: { type: "string" },
  url: { type: "string" },
  bearer: { type: "string" },
  topic: { type: "string" },
  id: { type: "string" },
  executor: { type: "string" },
  "timeout-ms": { type: "string" },
  status: { type: "string" },
  admission: { type: "string" },
  consumer: { type: "string" },
  limit: { type: "string" },
  port: { type: "string" },
  host: { type: "string" },
  config: { type: "string" },
};

async function webhookServe({ values, openStore, plan }) {
  const port = values.port ? Number(values.port) : undefined;
  if (port !== undefined && !(Number.isInteger(port) && port >= 1 && port <= 65535)) {
    fail(`winch: --port must be 1-65535, got ${JSON.stringify(values.port)}`);
  }
  const store = openStore(loadConfig(values));
  const serverLogger = makeLogger();
  const host = values.host ?? "127.0.0.1";
  let srv;
  try {
    srv = await startDispatchServer({ store, port, host, logger: serverLogger });
    serverLogger.info(`winch: dispatch on http://${host}:${srv.port} (webhooks; queue pump; lease sweep)`);
  } catch (err) {
    store.close();
    fail(String(err?.message ?? err));
  }
  try {
    runLongLivedServer({
      store,
      plan,
      logger: serverLogger,
      closeServer: () => srv.close(),
    });
  } catch (err) {
    fail(String(err?.message ?? err));
  }
}

function webhookList({ store, values }) {
  console.log(JSON.stringify(store.webhook.list({
    topic: values.topic ?? null,
    harness: values.harness ?? null,
  }).map((r) => ({
    topic: r.topic,
    id: r.id,
    harness: r.harness,
    executorId: r.executorId,
    url: r.url,
    bearer: "<set>",
    timeoutMs: r.timeoutMs,
    lastSeenAt: r.lastSeenAt,
    instanceId: r.instanceId,
    generation: r.generation,
    state: r.state,
    failureCount: r.failureCount,
    disabledAt: r.disabledAt,
    leaseUntil: r.leaseUntil,
    managed: r.managed,
  })), null, 2));
}

function webhookDeliveries({ store, values }) {
  const limit = values.limit !== undefined ? Number(values.limit) : null;
  if (limit !== null && (!Number.isInteger(limit) || limit <= 0)) {
    fail(`winch: --limit must be a positive integer, got ${JSON.stringify(values.limit)}`);
  }
  const rows = store.delivery.list({
    admissionId: values.admission ?? null,
    consumerId: values.consumer ?? null,
    status: values.status ?? null,
    limit,
  });
  console.log(JSON.stringify({
    count: rows.length,
    rows: rows.map((r) => ({
      id: r.id,
      admissionId: r.admission_id,
      attemptNo: r.attempt_no,
      eventId: r.event_id,
      consumerId: r.consumer_id,
      status: r.status,
      attempts: r.attempts,
      nextAt: r.next_at,
      lastStatus: r.last_status,
      lastError: r.last_error,
      deliveredAt: r.delivered_at,
      deadAt: r.dead_at,
    })),
  }, null, 2));
}

function upsertWebhookAndReport({ store, values, topic, timeoutMs, bearer, id, executorId, generated }) {
  const row = store.webhook.upsert({
    topic,
    id,
    harness: values.harness ?? null,
    executorId,
    url: values.url,
    bearer,
    timeoutMs,
    managed: false,
    fresh: true,
  });
  console.log(JSON.stringify({
    topic: row.topic,
    id: row.id,
    harness: row.harness,
    executorId: row.executorId,
    url: row.url,
    bearer: generated ? bearer : "<set>",
    timeoutMs: row.timeoutMs,
    lastSeenAt: row.lastSeenAt,
    instanceId: row.instanceId,
    generation: row.generation,
    state: row.state,
    failureCount: row.failureCount,
    managed: row.managed,
  }, null, 2));
}

// Registering a webhook: the bearer comes from --bearer, else the environment,
// else it is generated; the dispatch topic additionally pins the executor.
const impl = {
  registerWebhook({ store, values }) {
    {
      if (!values.url) fail("winch webhook register requires --url U");
      const topic = (values.topic ?? "dispatch").trim();
      if (!topic) fail("winch webhook register requires a non-empty --topic");
      if (topic === "dispatch" && !values.harness) {
        fail("winch webhook register --topic dispatch requires --harness H");
      }
      const timeoutMs = values["timeout-ms"] !== undefined ? Number(values["timeout-ms"]) : null;
      if (timeoutMs !== null && (!Number.isInteger(timeoutMs) || timeoutMs <= 0)) {
        fail(`winch: --timeout-ms must be a positive integer, got ${JSON.stringify(values["timeout-ms"])}`);
      }
      const envBearer = (process.env.WINCH_WEBHOOK_BEARER ?? "").trim();
      const generated = !values.bearer && !envBearer;
      const bearer = values.bearer || envBearer || crypto.randomBytes(32).toString("hex");
      const id = values.id ?? values.executor ?? manualExecutorId(values.url);
      const executorId = values.executor ?? (topic === "dispatch" ? id : null);
      upsertWebhookAndReport({ store, values, topic, timeoutMs, bearer, id, executorId, generated });
    }
  },
};

function webhookRevoke({ store, values }) {
  const topic = (values.topic ?? "dispatch").trim();
  const id = values.id ?? values.executor;
  if (!topic || !id) fail("winch webhook revoke requires --id E");
  const removed = store.webhook.remove({ topic, id });
  if (!removed) fail(`no webhook endpoint for ${topic}/${id}`, 1);
  console.log(JSON.stringify({ revoked: `${topic}/${id}` }));
}

async function webhookTest({ store, values }) {
  const topic = (values.topic ?? "dispatch").trim();
  const id = values.id ?? values.executor;
  const rows = store.webhook.list({ topic, harness: values.harness ?? null })
    .filter((r) => !id || r.id === id);
  if (!rows.length) fail(`no webhook endpoint for ${topic}${id ? `/${id}` : ""}`, 1);
  const results = await Promise.all(rows.map(async (row) => {
    const timeoutMs = row.timeoutMs ?? store.config.webhookTimeoutMs ?? 3000;
    try {
      const res = await fetch(row.url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${row.bearer}` },
        body: JSON.stringify({ type: "ping", topic: row.topic, id: row.id, harness: row.harness, executorId: row.executorId, at: Date.now() }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text().catch(() => "");
      return { topic: row.topic, id: row.id, harness: row.harness, executorId: row.executorId, url: row.url, ok: res.ok, status: res.status, body: text.slice(0, 500) };
    } catch (err) {
      return { topic: row.topic, id: row.id, harness: row.harness, executorId: row.executorId, url: row.url, ok: false, status: 0, error: String(err?.message ?? err) };
    }
  }));
  console.log(JSON.stringify(results, null, 2));
  if (results.some((r) => !r.ok)) process.exitCode = 1;
}

export async function runWebhook({ rest, openStore, plan }) {
  const [sub, ...subRest] = rest;
  if (!WEBHOOK_VERBS.includes(sub)) fail(WEBHOOK_USAGE);
  const { values } = parseArgs({ args: subRest, options: WEBHOOK_OPTIONS });
  if (sub === "bearer") {
    console.log(crypto.randomBytes(32).toString("hex"));
    return;
  }
  if (sub === "serve") return webhookServe({ values, openStore, plan });
  const store = openStore(loadConfig(values));
  try {
    if (sub === "list") return webhookList({ store, values });
    if (sub === "deliveries") return webhookDeliveries({ store, values });
    if (sub === "register") return impl.registerWebhook({ store, values });
    if (sub === "revoke") return webhookRevoke({ store, values });
    await webhookTest({ store, values });
  } finally {
    store.close();
  }
}
