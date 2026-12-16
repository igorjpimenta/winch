import { parseArgs } from "node:util";
import { fail } from "./runtime.js";

export async function runRepo({ rest, openStore }) {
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
}
