// store/index.js — data layer over better-sqlite3.
//
// One recursive `items` table holds epics, stories and tasks; `item_state`
// carries the mutable half, `attempts` one row per claim, `work_sessions` the
// actor, `item_events` the append-only ledger. The `epic`/`story`/`task`
// facades preserve the tool-facing method names on top of that model.
//
// Concurrency: WAL mode enabled. CLI and gateway processes can read/write the
// same DB concurrently; sqlite serializes the writes. Every multi-row
// transition (claim + attempt + event, gate + event, drop) runs inside one
// BEGIN IMMEDIATE transaction.

import path from "node:path";
import { resolveConfig } from "../config.js";
import { resolveDbPath } from "./paths.js";
import { openDatabase } from "./db.js";
import {
  EPIC_STATUSES,
  STORY_STATUSES,
  TASK_STATUSES,
  EXECUTION_KINDS,
  ITEM_KINDS,
} from "./schema.js";
import { createCore, jsonIn, MAX_ATTEMPTS } from "./core.js";
import { createItemApi } from "./items.js";
import { createAttemptApi } from "./attempts.js";
import { createArtifactApi } from "./artifacts.js";
import { createEpicApi } from "./epics.js";
import { createStoryApi } from "./stories.js";
import { createTaskApi } from "./tasks.js";
import { createClaimMethods } from "./claims.js";
import { createGateMethods } from "./gates.js";
import { createSweepMethods } from "./sweep.js";
import { createDepApi } from "./deps/api.js";
import { createWebhookApi } from "./webhook.js";
import { createEventApi } from "./events.js";
import { createAdmissionApi } from "./admission.js";
import { createDeliveryApi } from "./delivery.js";
import { createResumeApi } from "./resume.js";
import { createDispatchEventApi } from "./dispatch-events.js";
import { observe } from "../dispatch/core.js";
import { toEventMessage } from "../dispatch/envelope.js";
import { createUsageApi } from "./usage.js";
import { createToolEventApi } from "./tool-events.js";
import { createCapabilityApi } from "./capabilities.js";
import { createCapabilityRegistry } from "../capabilities/index.js";
import { runPluginMigrations } from "../plugins/migrations.js";

export { MAX_ATTEMPTS };
export { EPIC_STATUSES, STORY_STATUSES, TASK_STATUSES, EXECUTION_KINDS, ITEM_KINDS };

function attachTaskMethods(core, apis) {
  const task = createTaskApi({ core, apis });
  apis.task = task;
  Object.assign(
    task,
    createClaimMethods({ core, apis }),
    createGateMethods({ core, apis }),
    createSweepMethods({ core, apis }),
  );
  return task;
}

function buildApis({ core, getStore, plugins, engineProbe, defaultWorkspaceRoot, defaultRepoRoot }) {
  const apis = {};
  const capabilities = createCapabilityRegistry({ core, defaultWorkspaceRoot, defaultRepoRoot, plugins });
  apis.workspace = capabilities.workspace;
  apis.repo = capabilities.repo;
  apis.capability = createCapabilityApi({ core, capabilities, getStore, engineProbe });
  apis.item = createItemApi({ core, apis });
  apis.attempt = createAttemptApi({ core });
  apis.artifact = createArtifactApi({ core });
  apis.epic = createEpicApi({ core, apis });
  apis.story = createStoryApi({ core, apis });
  attachTaskMethods(core, apis);
  apis.dep = createDepApi({ core });
  apis.webhook = createWebhookApi({ core });
  apis.event = createEventApi({ core });
  apis.admission = createAdmissionApi({ core });
  apis.delivery = createDeliveryApi({ core });
  apis.resume = createResumeApi({ core });
  apis.dispatchEvent = createDispatchEventApi({ core });
  apis.usage = createUsageApi({ core });
  apis.toolUse = createToolEventApi({ core });
  return apis;
}

function storeApiEntries(db, core, apis) {
  return {
    attempt: apis.attempt,
    session: {
      ensure: core.ensureSession,
      get(id) { return db.prepare("SELECT * FROM work_sessions WHERE id=?").get(id) ?? null; },
      forItem(itemId) { return db.prepare("SELECT * FROM work_sessions WHERE item_id=? ORDER BY created_at DESC").all(itemId); },
    },
    artifact: apis.artifact,
    event: apis.event,
    admission: apis.admission,
    delivery: apis.delivery,
    resume: apis.resume,
    dispatchEvent: apis.dispatchEvent,
    usage: apis.usage,
    toolUse: apis.toolUse,
    epic: apis.epic,
    story: apis.story,
    task: apis.task,
    capability: apis.capability,
    workspace: apis.workspace,
    repo: apis.repo,
    dep: apis.dep,
    webhook: apis.webhook,
  };
}

function buildStore({ db, orm, finalPath, cfg, plugins, core, apis }) {
  return {
    dbPath: finalPath,
    plugins,
    db,
    orm,
    path: finalPath,
    get workspaceRoot() { return apis.workspace.root(); },
    config: cfg,
    item: apis.item,
    state: {
      get(itemId) {
        const r = db.prepare("SELECT * FROM item_state WHERE item_id=?").get(itemId);
        return r ? { ...r, state_json: jsonIn(r.state_json) ?? {} } : null;
      },
    },
    ...storeApiEntries(db, core, apis),
    itemKindOf(id) { return apis.item.kindOf(id); },
    close() { db.close(); },
  };
}

function scheduleDispatchNotify({ notifyDispatch, url, token, state }) {
  if (!notifyDispatch || state.scheduled) return;
  state.scheduled = true;
  queueMicrotask(() => {
    state.scheduled = false;
    const headers = { "content-type": "application/json" };
    if (token) headers.authorization = `Bearer ${token}`;
    fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({ type: "notify" }),
      signal: AbortSignal.timeout(500),
    }).catch(() => {});
  });
}

function wireEventHook({ core, store, scheduleNotify }) {
  core.setEventHook((eventId) => {
    const row = core.eventById(eventId);
    if (!row) return;
    observe(store, toEventMessage(store, row, { includeArtifacts: false }), row.created_at ?? Date.now());
    scheduleNotify();
  });
}

export function createStore({ dbPath, logger, config: explicitConfig, notifyDispatch = false, notifyUrl = null, plugins = null, engineProbe = undefined } = {}) {
  const finalPath = dbPath || resolveDbPath();
  const { sqlite: db, orm } = openDatabase({ dbPath: finalPath, logger });
  try {
    runPluginMigrations({ db, plugins: plugins?.plugins ?? [], now: Date.now, logger });
  } catch (err) {
    try { db.close(); } catch { /* already closed — the migration error below is what matters */ }
    throw err;
  }
  const cfg = resolveConfig({ explicit: explicitConfig ?? {} });
  const defaultWorkspaceRoot = path.join(path.dirname(finalPath), "workspaces");
  const defaultRepoRoot = path.join(path.dirname(finalPath), "repos");
  const core = createCore({ db, cfg });

  const notifyBase = cfg.dispatchUrl || `http://127.0.0.1:${cfg.dispatchPort}`;
  const targetUrl = notifyUrl ?? `${notifyBase.replace(/\/+$/, "")}/dispatch/notify`;
  const apis = buildApis({ core, getStore: () => store, plugins, engineProbe, defaultWorkspaceRoot, defaultRepoRoot });
  const store = buildStore({ db, orm, finalPath, cfg, plugins, core, apis });
  const notifyState = { scheduled: false };
  const scheduleNotify = () => scheduleDispatchNotify({ notifyDispatch, url: targetUrl, token: cfg.dispatchToken, state: notifyState });
  wireEventHook({ core, store, scheduleNotify });

  return store;
}
