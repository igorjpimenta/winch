import { parseArgs } from "node:util";
import { fail } from "../../cli/runtime.js";

const REPO_VERBS = ["bind", "show", "list", "check", "checkout", "prune", "remote"];
const REPO_USAGE = "usage: winch capability repo (bind|show|list|check|checkout|prune|remote) …";

const REPO_OPTIONS = {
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
};

function runRepoRemote({ subRest, openStore }) {
  const [action, ...restRemote] = subRest;
  if (!["add", "list"].includes(action)) fail("usage: winch capability repo remote (add --remote URL|list)");
  const { values } = parseArgs({ args: restRemote, options: { remote: { type: "string" } } });
  if (action === "add" && !values.remote) fail("usage: winch capability repo remote add --remote URL");
  const store = openStore();
  try {
    const out = action === "add"
      ? store.repo.actions.remote_add({ store, args: { remote: values.remote } })
      : store.repo.remoteList();
    console.log(JSON.stringify(out, null, 2));
  } catch (e) {
    store.close();
    fail(`winch: ${e.message}`, 1);
  }
  store.close();
}

function runRepoPrune({ values, openStore }) {
  const olderThanMs = values["older-than-ms"] === undefined ? 0 : Number(values["older-than-ms"]);
  if (!Number.isInteger(olderThanMs) || olderThanMs < 0) fail("winch: --older-than-ms must be a non-negative integer");
  const store = openStore();
  try {
    const out = store.repo.actions.prune({
      store,
      args: { olderThanMs, dryRun: Boolean(values["dry-run"]), force: Boolean(values.force) },
    });
    console.log(JSON.stringify(out, null, 2));
  } catch (e) {
    store.close();
    fail(`winch: ${e.message}`, 1);
  }
  store.close();
}

function runRepoBind({ store, values, scope }) {
  const actions = store.repo.actions;
  const bound = store.repo.taskIds(scope).map((itemId) => actions.bind({
    store,
    itemId,
    args: {
      remote: values.remote,
      base: values.base,
      branch: values.branch,
      force: Boolean(values.force),
    },
    cli: true,
  }));
  const out = values.item ? bound[0] : { bound, count: bound.length };
  console.log(JSON.stringify(out, null, 2));
}

function runRepoList({ store, values }) {
  const out = store.repo.actions.list({
    store,
    itemId: null,
    args: {
      itemId: values.item,
      storyId: values.story,
      epicId: values.epic,
      remote: values.remote,
    },
  });
  console.log(JSON.stringify(out, null, 2));
}

function runRepoCheck({ store, values, scope, timeoutMs }) {
  const actions = store.repo.actions;
  const results = store.repo.taskIds(scope).map((itemId) => actions.check({
    store,
    itemId,
    args: { timeoutMs },
  }));
  const out = { results, count: results.length, failed: results.filter((r) => !r.ok).length };
  console.log(JSON.stringify(out, null, 2));
  if (out.failed > 0) process.exitCode = 1;
}

// One checkout attempt in the bulk path: failures become a result row, so
// the slice keeps going past a dirty or broken tree.
async function checkoutOne({ store, actions, values, timeoutMs, itemId }) {
  try {
    const row = await actions.checkout({
      store,
      itemId,
      args: { force: Boolean(values.force), timeoutMs },
    });
    return {
      item_id: itemId,
      ok: row?.state === "ready",
      state: row?.state ?? null,
      path: row?.path ?? null,
      error: row?.error ?? null,
    };
  } catch (e) {
    return {
      item_id: itemId,
      ok: false,
      state: null,
      path: store.repo.get(itemId)?.path ?? null,
      error: String(e?.message ?? e),
    };
  }
}

async function runRepoCheckoutAll({ store, values, scope, timeoutMs }) {
  const actions = store.repo.actions;
  const results = [];
  for (const itemId of store.repo.taskIds(scope)) {
    results.push(await checkoutOne({ store, actions, values, timeoutMs, itemId }));
  }
  const out = { results, count: results.length, failed: results.filter((r) => !r.ok).length };
  console.log(JSON.stringify(out, null, 2));
  if (out.failed > 0) process.exitCode = 1;
}

async function dispatchRepoAction({ store, sub, values, scope, timeoutMs }) {
  if (sub === "bind") return runRepoBind({ store, values, scope });
  if (sub === "show") {
    console.log(JSON.stringify(store.capability.read("repo", values.item), null, 2));
    return;
  }
  if (sub === "list") return runRepoList({ store, values });
  if (sub === "check") return runRepoCheck({ store, values, scope, timeoutMs });
  await runRepoCheckoutAll({ store, values, scope, timeoutMs });
}

export async function runRepo({ rest, openStore }) {
  const [sub, ...subRest] = rest;
  if (!REPO_VERBS.includes(sub)) fail(REPO_USAGE);
  if (sub === "remote") return runRepoRemote({ subRest, openStore });
  const { values } = parseArgs({ args: subRest, options: REPO_OPTIONS });
  const scope = { itemId: values.item, storyId: values.story, epicId: values.epic };
  const hasScope = Boolean(values.item || values.story || values.epic);
  const timeoutMs = values["timeout-ms"] === undefined ? 30_000 : Number(values["timeout-ms"]);
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) fail("winch: --timeout-ms must be a positive integer");
  if (sub === "prune") return runRepoPrune({ values, openStore });
  if (sub === "show" && !values.item) fail("winch capability repo show requires --item ID");
  if (sub !== "list" && !hasScope) fail(`winch capability repo ${sub} requires --item, --story or --epic`);
  if (sub === "bind" && !values.remote) fail("winch capability repo bind requires --remote URL|KEY");
  if (sub === "bind" && values.branch) {
    // The convention is what phase 3 will discover by name; a custom branch
    // is allowed and takes that guarantee with it.
    console.error("winch: --branch overrides winch/<item-id>; the phase-3 PR loop will not find this branch by convention");
  }
  const store = openStore();
  try {
    await dispatchRepoAction({ store, sub, values, scope, timeoutMs });
  } catch (e) {
    store.close();
    fail(`winch: ${e.message}`, 1);
  }
  store.close();
}
