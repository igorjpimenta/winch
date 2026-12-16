// cli.js — winch subcommands over the shared store. Every subcommand that
// needs the DB resolves it through store/paths.js: WINCH_DB, else
// ~/.winch/store.sqlite.

import { readFileSync } from "node:fs";
import crypto from "node:crypto";
import { parseArgs } from "node:util";
import { createStore } from "./store/index.js";
import { readyTasks } from "./readiness.js";
import { tick } from "./watcher.js";
import { closeHitlAndFreeParents, isHitlChild } from "./hitl.js";
import { startMcpServer } from "./mcp/stdio.js";
import { startDispatchServer } from "./dispatch/server.js";
import { declaredFromEnv } from "./identity/index.js";
import { HUMAN_AGENT } from "./identity/reserved.js";
import { resolveDbPath } from "./store/paths.js";
import { CAPABILITIES } from "./capabilities/index.js";
import { loadPlugins } from "./plugins/loader.js";
import { runDoctor } from "./plugins/doctor.js";
import { startServerTasks } from "./plugins/tasks.js";

export { resolveDbPath };

// stdout is the data channel for every subcommand; diagnostics go to stderr.
function makeLogger() {
  return {
    info: (...a) => console.error(...a),
    warn: (...a) => console.error(...a),
    error: (...a) => console.error(...a),
  };
}

// Long-lived servers start plugin server tasks only after the transport is
// listening, and stop them before closing the store on shutdown.
function runLongLivedServer({ store, plan, logger, closeServer, watchStdin = false }) {
  let tasks;
  try {
    tasks = startServerTasks({ plan, store, logger });
  } catch (err) {
    try { void closeServer?.(); } catch {}
    try { store.close(); } catch {}
    throw err;
  }
  let closing = false;
  const cleanup = async () => {
    if (closing) return;
    closing = true;
    try { await tasks.stop(); } catch (err) {
      logger?.warn?.(`winch: plugin server task stop failed: ${err?.message ?? err}`);
    }
    try { await closeServer?.(); } catch (err) {
      logger?.warn?.(`winch: server close failed: ${err?.message ?? err}`);
    }
    try { store.close(); } catch {}
  };
  const onSignal = () => { void cleanup().then(() => process.exit(0)); };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  if (watchStdin) {
    let ended = false;
    const onEnd = () => {
      if (ended) return;
      ended = true;
      void cleanup().then(() => { process.exitCode = 0; });
    };
    process.stdin.once("end", onEnd);
    process.stdin.once("close", onEnd);
  }
}

// --config takes a JSON object or a path to a JSON file, the way --harness
// takes a name: explicit object > WINCH_* env > code defaults. Malformed
// config fails the command, naming the key.
function loadConfig(values) {
  if (!values.config) return undefined;
  const raw = String(values.config);
  try {
    return JSON.parse(raw);
  } catch {
    try {
      return JSON.parse(readFileSync(raw, "utf8"));
    } catch (err) {
      fail(`winch: --config is neither JSON nor a readable file: ${err?.message ?? err}`);
    }
  }
}

const USAGE = `usage: winch <command>

  serve --mcp stdio|http [--port N] [--host H] [--config JSON|PATH]
                                      serve the backlog tools over MCP stdio or Streamable HTTP
                                      (stdio harness from WINCH_HARNESS env only; agent+session stamped per call)
  watch                                  one watcher tick (JSON manifest on stdout)
  resume <taskId> [--actor <name>]       resolve a human gate: blocked → ready
  next                                   list the current ready queue
  hitl [--status S]                      list the human-in-the-loop queue (review children)
  resolve <taskId> [--note N]            human closes a HITL child; frees parked parents
  doctor [--fix]                         diagnose plugin pins and installed package versions; --fix installs exact pins
  plugins <namespace> <subcommand> …     plugin-provided commands (e.g. plugins github login|status|logout)
  webhook serve [--port N] [--host H] [--config JSON|PATH]  serve dispatch registration, recovery and the wake pump
  webhook bearer                           generate a dispatch bearer
  webhook register --topic T [--harness H] [--executor E] --url U [--id I] [--bearer B] [--timeout-ms N]
                                           register or replace a webhook subscription
  webhook list [--topic T] [--harness H]  list webhook subscriptions (bearer redacted)
  webhook deliveries [--status S] [--admission ID] [--consumer ID] [--limit N]
                                           list per-consumer delivery ledger rows
  webhook revoke [--topic T] --id I       remove a webhook subscription
  webhook test [--topic T] [--harness H] [--id I]
                                           POST a ping to webhook subscriptions
  capability list                          list capabilities: what each adds, its toggle, and how a declaration is satisfied
  capability set <name> [--enabled|--disabled] [--config JSON|PATH]
                                           toggle a capability or replace its settings
  capability provision <name> --item ID    create a layer the item is missing
  repo bind (--item|--story|--epic) ID --remote URL|KEY [--base B] [--branch N] [--force]
                                           bind tasks to a remote; no clone happens here
  repo show --item ID                      what one task is bound to, and whether a worktree exists
  repo list [--item|--story|--epic ID] [--remote KEY]
                                           every binding, with the live tree and dirty state
  repo check (--item|--story|--epic) ID    resolve the remote and base without cloning
  repo checkout (--item|--story|--epic) ID [--force]
                                           clone or fetch the shared clone, add the worktree
  repo prune [--older-than-ms N] [--dry-run] [--force]
                                           delete clones no task is bound to; keeps unpushed work
  repo remote add --remote URL             record a remote before any task exists
  repo remote list                         repositories, their clones and unpushed branches`;

function fail(msg, code = 2) {
  console.error(msg);
  process.exit(code);
}

function manualExecutorId(url) {
  return `manual-${crypto.createHash("sha256").update(String(url)).digest("hex").slice(0, 12)}`;
}

export async function runCli(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === undefined || cmd === "--help" || cmd === "-h" || cmd === "help") {
    console.log(USAGE);
    return;
  }
  if (cmd === "doctor") {
    let fix = false;
    try {
      const { values } = parseArgs({
        args: rest,
        options: { fix: { type: "boolean" } },
        allowPositionals: false,
      });
      fix = Boolean(values.fix);
    } catch {
      fail("usage: winch doctor [--fix]");
    }
    const result = await runDoctor({ fix });
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
    return;
  }
  let plan;
  try {
    plan = await loadPlugins({
      logger: { info: () => {}, warn: (...a) => console.error(...a) },
    });
  } catch (err) {
    fail(String(err?.message ?? err), 1);
  }
  const logger = makeLogger();
  const openStore = (explicitConfig) => createStore({
    dbPath: resolveDbPath(),
    config: explicitConfig,
    notifyDispatch: true,
    plugins: plan,
  });
  switch (cmd) {
    case "watch": {
      const { values } = parseArgs({
        args: rest,
        options: { config: { type: "string" } },
        allowPositionals: true,
      });
      const store = openStore(loadConfig(values));
      try {
        console.log(JSON.stringify(tick(store)));
      } finally {
        store.close();
      }
      return;
    }

    case "resume": {
      const { values, positionals } = parseArgs({
        args: rest,
        options: { actor: { type: "string" } },
        allowPositionals: true,
      });
      const taskId = positionals[0];
      if (!taskId) fail("usage: winch resume <taskId> [--actor <name>]");
      const store = openStore();
      try {
        const r = store.task.resumeGate({ id: taskId, actor: values.actor ?? "operator" });
        if (!r) fail(`not resumable: ${taskId}`, 1);
        console.log(JSON.stringify(r, null, 2));
      } finally {
        store.close();
      }
      return;
    }

    case "next": {
      const store = openStore();
      try {
        // Human work lives in `winch hitl` — keep it out of the agent queue.
        const rows = readyTasks(store, { limit: 20 })
          .filter((r) => r.task.assignee_agent !== HUMAN_AGENT);
        console.log(JSON.stringify(
          rows.map((r) => ({ taskId: r.task.id, title: r.task.title, assigned: r.task.assignee_agent, story: r.story.id, epic: r.epic.id })),
          null, 2
        ));
      } finally {
        store.close();
      }
      return;
    }

    case "hitl": {
      const { values } = parseArgs({
        args: rest,
        options: { status: { type: "string" }, config: { type: "string" } },
        allowPositionals: true,
      });
      const store = openStore(loadConfig(values));
      try {
        const want = values.status ?? null;
        const rows = store.item.list({ kind: "task" })
          .filter((t) => isHitlChild(t))
          .filter((t) => (want ? t.status === want : t.status !== "done" && t.status !== "cancelled"))
          .map((t) => {
            const artifacts = store.artifact.listFor(t.id);
            const parents = store.dep.listIncoming(t.id)
              .map((e) => store.task.get(e.from_id))
              .filter(Boolean)
              .map((p) => ({ id: p.id, title: p.title, status: p.status }));
            // artifacts.uri is globally unique — a PR attached before spawn
            // sits on the parent; surface both so the reviewer finds the link.
            const parentUris = new Set(artifacts.map((a) => a.uri));
            for (const p of store.dep.listIncoming(t.id)) {
              for (const a of store.artifact.listFor(p.from_id)) {
                if (!parentUris.has(a.uri)) {
                  artifacts.push({ ...a, via: p.from_id });
                  parentUris.add(a.uri);
                }
              }
            }
            return {
              taskId: t.id,
              title: t.title,
              status: t.status,
              acceptance: t.acceptance,
              artifacts: artifacts.map((a) => ({ kind: a.kind, uri: a.uri, label: a.label, via: a.via })),
              parents,
            };
          });
        console.log(JSON.stringify(rows, null, 2));
      } finally {
        store.close();
      }
      return;
    }

    case "resolve": {
      const { values, positionals } = parseArgs({
        args: rest,
        options: { note: { type: "string" }, config: { type: "string" } },
        allowPositionals: true,
      });
      const taskId = positionals[0];
      if (!taskId) fail("usage: winch resolve <taskId> [--note <text>]");
      const store = openStore(loadConfig(values));
      try {
        const task = store.task.get(taskId);
        if (!task) fail(`winch resolve: not found: ${taskId}`);
        if (!isHitlChild(task)) {
          fail(`winch resolve: ${taskId} is not a HITL child (assignee ${task.assignee_agent ?? "none"}) — only human-assigned review children resolve here`);
        }
        if (task.status === "done" || task.status === "cancelled") {
          console.log(JSON.stringify({ ok: true, task: { id: task.id, status: task.status }, doneTasks: [], alreadyResolved: true }, null, 2));
          return;
        }
        const note = values.note ?? "resolved by operator";
        const out = closeHitlAndFreeParents(store, task.id, {
          actor: "operator",
          resultSummary: note,
          note: `hitl resolved: ${note}`,
        });
        console.log(JSON.stringify({
          ok: true,
          task: { id: task.id, status: store.task.get(task.id)?.status },
          doneTasks: out.doneTasks,
          freedParents: out.resumed,
        }, null, 2));
      } finally {
        store.close();
      }
      return;
    }

    case "serve": {
      let values;
      try {
        ({ values } = parseArgs({
          args: rest,
          options: {
            mcp: { type: "string" },
            port: { type: "string" },
            host: { type: "string" },
            config: { type: "string" },
          },
        }));
      } catch {
        fail("usage: winch serve --mcp stdio|http [--port N] [--host H] [--config JSON|PATH]");
      }
      if (values.mcp !== undefined && values.mcp !== "stdio" && values.mcp !== "http") {
        fail(`winch: --mcp must be stdio or http, got ${JSON.stringify(values.mcp)}`);
      }
      if (values.mcp === undefined) {
        fail("usage: winch serve --mcp stdio|http [--port N] [--host H] [--config JSON|PATH]");
      }
      // localhost-only unless asked: streams and tool traffic carry raw
      // store rows, so they stay behind loopback or a bearer-checked proxy.
      const host = values.host ?? "127.0.0.1";
      const port = values.port ? Number(values.port) : undefined;
      if (port !== undefined && !(Number.isInteger(port) && port >= 1 && port <= 65535)) {
        fail(`winch: --port must be 1-65535, got ${JSON.stringify(values.port)}`);
      }
      const serverLogger = makeLogger();
      if (values.mcp === "stdio") {
        // Harness is env-only here by design: the spawner owns identity.
        let base;
        try {
          base = declaredFromEnv();
        } catch (err) {
          fail(String(err?.message ?? err));
        }
        const store = openStore(loadConfig(values));
        let server;
        try {
          server = await startMcpServer({ store, base, logger: serverLogger });
        } catch (err) {
          store.close();
          fail(String(err?.message ?? err));
        }
        try {
          runLongLivedServer({
            store,
            plan,
            logger: serverLogger,
            closeServer: () => server.close(),
            watchStdin: true,
          });
        } catch (err) {
          fail(String(err?.message ?? err));
        }
        return;
      }
      if (values.mcp === "http") {
        const store = openStore(loadConfig(values));
        let srv;
        try {
          const { startMcpHttpServer } = await import("./mcp/http.js");
          srv = await startMcpHttpServer({ store, port, host, logger: serverLogger });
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
        return;
      }
      return;
    }

    case "webhook": {
      const [sub, ...subRest] = rest;
      if (!["serve", "bearer", "register", "list", "deliveries", "revoke", "test"].includes(sub)) {
        fail("usage: winch webhook (serve|bearer|register|list|deliveries|revoke|test) …");
      }
      const { values } = parseArgs({
        args: subRest,
        options: {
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
        },
      });
      if (sub === "bearer") {
        console.log(crypto.randomBytes(32).toString("hex"));
        return;
      }
      if (sub === "serve") {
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
        return;
      }
      const store = openStore(loadConfig(values));
      try {
        if (sub === "list") {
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
          return;
        }
        if (sub === "deliveries") {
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
          return;
        }
        if (sub === "register") {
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
          return;
        }
        if (sub === "revoke") {
          const topic = (values.topic ?? "dispatch").trim();
          const id = values.id ?? values.executor;
          if (!topic || !id) fail("winch webhook revoke requires --id E");
          const removed = store.webhook.remove({ topic, id });
          if (!removed) fail(`no webhook endpoint for ${topic}/${id}`, 1);
          console.log(JSON.stringify({ revoked: `${topic}/${id}` }));
          return;
        }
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
      } finally {
        store.close();
      }
      return;
    }

    case "capability": {
      const [sub, name, ...subRest] = rest;
      const view = (store, r) => {
        const meta = (store.capability.modules?.[r.name] ?? CAPABILITIES[r.name])?.meta ?? {};
        return {
          name: r.name,
          enabled: r.enabled,
          known: r.known,
          appliesTo: meta.kinds ?? [],
          summary: meta.summary ?? null,
          satisfiedBy: meta.satisfiedBy ?? null,
          config: r.config,
          updated_at: r.updated_at,
        };
      };
      if (sub === "list") {
        const store = openStore();
        try {
          console.log(JSON.stringify(store.capability.list().map((r) => view(store, r)), null, 2));
        } finally {
          store.close();
        }
        return;
      }
      if (!["set", "provision"].includes(sub)) fail("usage: winch capability (list|set|provision) …");
      if (!name) fail(`usage: winch capability ${sub} <name> …`);
      if (!CAPABILITIES[name]) fail(`unknown capability: ${name} (known: ${Object.keys(CAPABILITIES).join(", ")})`);
      const { values } = parseArgs({
        args: subRest,
        options: {
          enabled: { type: "boolean" },
          disabled: { type: "boolean" },
          config: { type: "string" },
          item: { type: "string" },
        },
      });
      if (sub === "provision") {
        if (!values.item) fail("usage: winch capability provision <name> --item ID");
        const store = openStore();
        let layer;
        try {
          layer = store.capability.provision(name, values.item);
        } catch (e) {
          store.close();
          fail(`winch: ${e.message}`);
        }
        store.close();
        console.log(JSON.stringify(layer, null, 2));
        return;
      }
      if (values.enabled && values.disabled) fail("winch: choose one of --enabled or --disabled");
      const config = values.config === undefined ? undefined : loadConfig(values);
      if (config !== undefined && (config === null || typeof config !== "object" || Array.isArray(config))) {
        fail("winch: --config must be a JSON object");
      }
      const enabled = values.enabled ? true : values.disabled ? false : undefined;
      if (enabled === undefined && config === undefined) {
        fail("winch: capability set needs --enabled, --disabled or --config");
      }
      const store = openStore();
      let row;
      try {
        row = store.capability.set(name, { enabled, config });
      } catch (e) {
        store.close();
        fail(`winch: ${e.message}`);
      }
      const out = view(store, row);
      store.close();
      console.log(JSON.stringify(out, null, 2));
      return;
    }

    case "plugins": {
      const [namespace, ...pluginArgs] = rest;
      if (!namespace) fail("usage: winch plugins <namespace> <subcommand> …");
      const handler = plan.commands?.get(namespace);
      if (!handler) {
        const loaded = plan.plugins.map((p) => p.name);
        fail(
          `winch: unknown plugin command namespace ${JSON.stringify(namespace)}` +
          (loaded.length ? ` (loaded: ${loaded.join(", ")})` : " (no plugins loaded)")
        );
      }
      let code;
      try {
        code = await handler(pluginArgs, {
          env: process.env,
          logger,
          openStore: (config) => openStore(config),
          stdout: process.stdout,
          stderr: process.stderr,
        });
      } catch (err) {
        console.error(`winch: plugins ${namespace} failed: ${err?.message ?? err}`);
        process.exitCode = 1;
        return;
      }
      if (typeof code === "number" && code !== 0) process.exitCode = code;
      return;
    }

    case "repo": {
      const [sub, ...subRest] = rest;
      const REPO_VERBS = ["bind", "show", "list", "check", "checkout", "prune", "remote"];
      if (!REPO_VERBS.includes(sub)) fail(`usage: winch repo (${REPO_VERBS.join("|")}) …`);

      if (sub === "remote") {
        const [action, ...restRemote] = subRest;
        if (!["add", "list"].includes(action)) fail("usage: winch repo remote (add --remote URL|list)");
        const { values } = parseArgs({ args: restRemote, options: { remote: { type: "string" } } });
        if (action === "add" && !values.remote) fail("usage: winch repo remote add --remote URL");
        const store = openStore();
        try {
          const out = action === "add" ? store.repo.remoteAdd({ remote: values.remote }) : store.repo.remoteList();
          console.log(JSON.stringify(out, null, 2));
        } catch (e) {
          store.close();
          fail(`winch: ${e.message}`, 1);
        }
        store.close();
        return;
      }

      const { values } = parseArgs({
        args: subRest,
        options: {
          item: { type: "string" },
          story: { type: "string" },
          epic: { type: "string" },
          remote: { type: "string" },
          base: { type: "string" },
          branch: { type: "string" },
          force: { type: "boolean" },
          "dry-run": { type: "boolean" },
          "older-than-ms": { type: "string" },
          "timeout-ms": { type: "string" },
        },
      });
      const scope = { itemId: values.item, storyId: values.story, epicId: values.epic };
      const hasScope = Boolean(values.item || values.story || values.epic);
      const timeoutMs = values["timeout-ms"] === undefined ? 30_000 : Number(values["timeout-ms"]);
      if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) fail("winch: --timeout-ms must be a positive integer");

      if (sub === "prune") {
        const olderThanMs = values["older-than-ms"] === undefined ? 0 : Number(values["older-than-ms"]);
        if (!Number.isInteger(olderThanMs) || olderThanMs < 0) fail("winch: --older-than-ms must be a non-negative integer");
        const store = openStore();
        try {
          const out = store.repo.prune({ olderThanMs, dryRun: Boolean(values["dry-run"]), force: Boolean(values.force) });
          console.log(JSON.stringify(out, null, 2));
        } catch (e) {
          store.close();
          fail(`winch: ${e.message}`, 1);
        }
        store.close();
        return;
      }

      if (sub === "show" && !values.item) fail("winch repo show requires --item ID");
      if (sub !== "list" && !hasScope) fail(`winch repo ${sub} requires --item, --story or --epic`);
      if (sub === "bind" && !values.remote) fail("winch repo bind requires --remote URL|KEY");
      if (sub === "bind" && values.branch) {
        // The convention is what phase 3 will discover by name; a custom branch
        // is allowed and takes that guarantee with it.
        console.error("winch: --branch overrides winch/<item-id>; the phase-3 PR loop will not find this branch by convention");
      }

      const store = openStore();
      try {
        if (sub === "bind") {
          const out = values.item
            ? store.repo.bind({ itemId: values.item, remote: values.remote, base: values.base, branch: values.branch, force: Boolean(values.force) })
            : store.repo.bindScope({ ...scope, remote: values.remote, base: values.base, branch: values.branch, force: Boolean(values.force) });
          console.log(JSON.stringify(out, null, 2));
        } else if (sub === "show") {
          console.log(JSON.stringify(store.capability.read("repo", values.item), null, 2));
        } else if (sub === "list") {
          console.log(JSON.stringify(store.repo.list({ ...scope, remote: values.remote }), null, 2));
        } else if (sub === "check") {
          const out = store.repo.checkScope({ ...scope, timeoutMs });
          console.log(JSON.stringify(out, null, 2));
          if (out.failed > 0) process.exitCode = 1;
        } else {
          const out = await store.repo.checkoutScope({ ...scope, force: Boolean(values.force), timeoutMs });
          console.log(JSON.stringify(out, null, 2));
          if (out.failed > 0) process.exitCode = 1;
        }
      } catch (e) {
        store.close();
        fail(`winch: ${e.message}`, 1);
      }
      store.close();
      return;
    }

    default:
      fail(`unknown command: ${cmd}\n\n${USAGE}`);
  }
}
