// cli/index.js — winch subcommands over the shared store. Every subcommand
// that needs the DB resolves it through store/paths.js: WINCH_DB, else
// ~/.winch/store.sqlite.

import { createStore } from "../store/index.js";
import { resolveDbPath } from "../store/paths.js";
import { loadPlugins } from "../plugins/loader.js";
import { USAGE } from "./usage.js";
import { fail, makeLogger } from "./runtime.js";
import { runWatch, runResume, runNext, runHitl, runResolve } from "./items.js";
import { runServe } from "./serve.js";
import { runWebhook } from "./webhook.js";
import { runCapability } from "./capability.js";
import { runDoctorCommand, runPluginsCommand } from "./plugins.js";

export { resolveDbPath };

const COMMANDS = {
  watch: runWatch,
  resume: runResume,
  next: runNext,
  hitl: runHitl,
  resolve: runResolve,
  serve: runServe,
  webhook: runWebhook,
  capability: runCapability,
  plugins: runPluginsCommand,
};

// Plugin discovery happens for every DB-backed command; a broken plugin
// environment fails the command before the store opens.
async function loadPluginPlan() {
  try {
    return await loadPlugins({
      logger: { info: () => {}, warn: (...a) => console.error(...a) },
    });
  } catch (err) {
    fail(String(err?.message ?? err), 1);
  }
}

export async function runCli(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === undefined || cmd === "--help" || cmd === "-h" || cmd === "help") {
    console.log(USAGE);
    return;
  }
  if (cmd === "doctor") {
    await runDoctorCommand({ rest });
    return;
  }
  const plan = await loadPluginPlan();
  const logger = makeLogger();
  const openStore = (explicitConfig) => createStore({
    dbPath: resolveDbPath(),
    config: explicitConfig,
    notifyDispatch: true,
    plugins: plan,
  });
  const run = COMMANDS[cmd];
  if (!run) {
    fail(`unknown command: ${cmd}\n\n${USAGE}`);
    return;
  }
  await run({ rest, openStore, plan, logger });
}
