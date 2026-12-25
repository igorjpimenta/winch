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
import { createMcpTokenApi } from "./mcp-tokens.js";
import { createApprovalApi } from "./approvals.js";
import { createRuntimeEndpointApi } from "./runtime-endpoints.js";
import { createCapabilityRegistry } from "../capabilities/index.js";
import { runPluginMigrations } from "../plugins/migrations.js";

export { MAX_ATTEMPTS };
export { EPIC_STATUSES, STORY_STATUSES, TASK_STATUSES, EXECUTION_KINDS, ITEM_KINDS };

export function createStore({ dbPath, logger, config: explicitConfig, notifyDispatch = false, notifyUrl = null, plugins = null, engineProbe = undefined } = {}) {
  const finalPath = dbPath || resolveDbPath();
  const { sqlite: db, orm } = openDatabase({ dbPath: finalPath, logger });
  try {
    runPluginMigrations({ db, plugins: plugins?.plugins ?? [], now: Date.now, logger });
  } catch (err) {
    try { db.close(); } catch {}
    throw err;
  }
  const cfg = resolveConfig({ explicit: explicitConfig ?? {} });
  const defaultWorkspaceRoot = path.join(path.dirname(finalPath), "workspaces");
  const defaultRepoRoot = path.join(path.dirname(finalPath), "repos");
  const core = createCore({ db, cfg });

  const apis = {};
  const capabilities = createCapabilityRegistry({ core, defaultWorkspaceRoot, defaultRepoRoot, plugins });
  apis.workspace = capabilities.workspace;
  apis.repo = capabilities.repo;
  apis.capability = createCapabilityApi({ core, capabilities, getStore: () => store, engineProbe });
  apis.item = createItemApi({ core, apis });
  apis.attempt = createAttemptApi({ core });
  apis.artifact = createArtifactApi({ core });
  apis.epic = createEpicApi({ core, apis });
  apis.story = createStoryApi({ core, apis });

  const task = createTaskApi({ core, apis });
  apis.task = task;
  Object.assign(
    task,
    createClaimMethods({ core, apis }),
    createGateMethods({ core, apis }),
    createSweepMethods({ core, apis }),
  );

  apis.dep = createDepApi({ core });
  apis.webhook = createWebhookApi({ core });
  apis.event = createEventApi({ core });
  apis.admission = createAdmissionApi({ core });
  apis.delivery = createDeliveryApi({ core });
  apis.resume = createResumeApi({ core });
  apis.dispatchEvent = createDispatchEventApi({ core });
  apis.usage = createUsageApi({ core });
  apis.mcpToken = createMcpTokenApi({ core });
  apis.toolUse = createToolEventApi({ core });
  apis.approval = createApprovalApi({ core, apis, getStore: () => store });
  apis.runtimeEndpoint = createRuntimeEndpointApi({ core });

  const notifyBase = process.env.WINCH_DISPATCH_URL ?? `http://127.0.0.1:${cfg.dispatchPort}`;
  const targetUrl = notifyUrl ?? `${notifyBase.replace(/\/+$/, "")}/dispatch/notify`;
  let notifyScheduled = false;

  function scheduleNotify() {
    if (!notifyDispatch || notifyScheduled) return;
    notifyScheduled = true;
    queueMicrotask(() => {
      notifyScheduled = false;
      const headers = { "content-type": "application/json" };
      const token = String(process.env.WINCH_DISPATCH_TOKEN ?? "").trim();
      if (token) headers.authorization = `Bearer ${token}`;
      fetch(targetUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({ type: "notify" }),
        signal: AbortSignal.timeout(500),
      }).catch(() => {});
    });
  }

  const store = {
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
    attempt: apis.attempt,
    session: {
      ensure: core.ensureSession,
      get(id) { return db.prepare("SELECT * FROM work_sessions WHERE id=?").get(id) ?? null; },
      forItem(itemId) { return db.prepare("SELECT * FROM work_sessions WHERE item_id=? ORDER BY created_at DESC").all(itemId); },
      boundItem({ harness, agent, session } = {}) {
        const row = db.prepare(`
          SELECT item_id FROM work_sessions
           WHERE harness=? AND agent_id=? AND external_session_id=?
           ORDER BY created_at DESC LIMIT 1
        `).get(String(harness ?? ""), String(agent ?? ""), String(session ?? ""));
        return row?.item_id ?? null;
      },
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
    mcpToken: apis.mcpToken,
    approval: apis.approval,
    runtimeEndpoint: apis.runtimeEndpoint,
    workspace: apis.workspace,
    repo: apis.repo,
    dep: apis.dep,
    webhook: apis.webhook,
    itemKindOf(id) { return apis.item.kindOf(id); },
    close() { db.close(); },
  };

  core.setEventHook((eventId) => {
    const row = core.eventById(eventId);
    if (!row) return;
    observe(store, toEventMessage(store, row, { includeArtifacts: false }), row.created_at ?? Date.now());
    scheduleNotify();
  });

  return store;
}
