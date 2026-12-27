// index.js — @igorjpimenta/winch-github plugin entry. Registration is
// declarative: migrations, the repo capability extension, the `github`
// CLI namespace, and the long-lived server poll task.

import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { VERSION } from "./core.js";
import { VERSION as PLUGIN_VERSION } from "./version.js";
import { migrations } from "./migrations.js";
import { HOST, parseTokenKey, evaluateTokenRow } from "./tokens.js";
import { actions, verbs, githubRepoRead } from "./repo-extension.js";
import { parsePollMs, startPollTask } from "./poll.js";
import { runGithubCommand } from "./cli.js";

export const version = PLUGIN_VERSION;

export async function diagnose({ env = process.env, dbPath } = {}) {
  const keyInfo = parseTokenKey(env);
  let row = null;
  if (dbPath && existsSync(dbPath)) {
    let db = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const table = db.prepare(
        "SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='github_tokens'"
      ).get();
      if (table) {
        row = db.prepare("SELECT * FROM github_tokens WHERE host=?").get(HOST) ?? null;
      }
    } catch {
      row = null;
    } finally {
      try { db?.close(); } catch {}
    }
  }
  const state = evaluateTokenRow({ row, keyInfo, host: HOST });
  return {
    disabled: state.disabled,
    reason: state.reason ?? null,
    connected: state.connected,
  };
}

function assertRegistrationApi(api) {
  if (!api || typeof api.coreVersion !== "string") {
    throw new Error("github: registration API is missing coreVersion");
  }
  if (api.coreVersion !== VERSION) {
    throw new Error(
      `github: requires @igorjpimenta/winch ${api.coreVersion}, imported core is ${VERSION} — core dependency differs from running core`
    );
  }
}

const plugin = {
  name: "github",
  version,
  diagnose,
  register(api) {
    assertRegistrationApi(api);
    parsePollMs(process.env);
    api.registerMigrations(migrations);
    api.extendCapability("repo", {
      verbs,
      actions,
      read: githubRepoRead,
    });
    const pluginInfo = {
      ...(api.pluginInfo ?? {}),
      coreVersion: api.coreVersion,
    };
    api.registerCommands("github", (argv, ctx = {}) => runGithubCommand(argv, {
      ...ctx,
      pluginInfo,
    }));
    api.registerServerTask("github.sync", ({ store, logger, signal }) => startPollTask({
      store,
      logger,
      signal,
      env: process.env,
    }));
  },
};

export default plugin;
