import { readFileSync } from "node:fs";
import crypto from "node:crypto";
import { startServerTasks } from "../plugins/tasks.js";

export function makeLogger() {
  return {
    info: (...a) => console.error(...a),
    warn: (...a) => console.error(...a),
    error: (...a) => console.error(...a),
  };
}

export function fail(msg, code = 2) {
  console.error(msg);
  process.exit(code);
}

// --config takes a JSON object or a path to a JSON file, the way --harness
// takes a name: explicit object > WINCH_* env > code defaults. Malformed
// config fails the command, naming the key.
export function loadConfig(values) {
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

export function manualExecutorId(url) {
  return `manual-${crypto.createHash("sha256").update(String(url)).digest("hex").slice(0, 12)}`;
}

// Long-lived servers start plugin server tasks only after the transport is
// listening, and stop them before closing the store on shutdown.
export function runLongLivedServer({ store, plan, logger, closeServer, watchStdin = false }) {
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
    watchStdinForEnd(() => { void cleanup().then(() => { process.exitCode = 0; }); });
  }
}

// The spawner closes our stdin when the harness exits: that end-of-stream is
// the shutdown signal for stdio servers, deduplicated like the signals are.
function watchStdinForEnd(onEnd) {
  let ended = false;
  const handle = () => {
    if (ended) return;
    ended = true;
    onEnd();
  };
  process.stdin.once("end", handle);
  process.stdin.once("close", handle);
}
