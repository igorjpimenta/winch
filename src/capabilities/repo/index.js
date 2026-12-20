import { createAdoption } from "./adoption.js";
import { createRepoSettings } from "./settings.js";
import { createRepoScope } from "./scope.js";
import { createRepoRemotes } from "./remotes.js";
import { createRepoBind } from "./bind.js";
import { createRepoCheckout } from "./checkout.js";
import { createRepoReads } from "./reads.js";
import { createRepoMaintenance } from "./maintenance.js";

// `state` is what the last checkout winch ran did, not what the disk says:
// an agent that creates the worktree itself never writes here, so `exists` is
// the live truth and this column only needs to explain a failure.
export const meta = {
  name: "repo",
  kinds: ["task"],
  layer: "repo_checkouts",
  // The worktree hangs off the workspace row, so the item lookup goes through
  // the directory that contains it.
  itemKey: { column: "workspace_id", via: "workspaces" },
  requires: ["workspace"],
  // The verbs shell out to git (clone, worktree list --porcelain, config), so
  // enabling refuses on a host without a new-enough git instead of failing
  // mid-verb with a bare ENOENT. worktree list --porcelain is the floor's
  // anchor (it landed in git 2.7); 2.20 keeps headroom for modern credential
  // and config handling. Checked only at enable: a mid-session uninstall is
  // rare enough that git's own ENOENT is an acceptable error there.
  host: [{ bin: "git", since: "2.20.0" }],
  liveStates: ["bound", "ready", "failed"],
  // A worktree exists only after checkout succeeded; `bound` is a registered
  // remote and branch with no directory yet, and `failed` is the attempt that
  // did not finish.
  satisfiedStates: ["ready"],
  lazy: true,
  summary: "a git worktree of a shared remote, on a branch of its own",
  satisfiedBy: "backlog_capability_bind bind, then backlog_capability_prepare checkout",
  verbs: {
    bind: {
      class: "bind",
      network: false,
      summary: "record the remote, base and branch",
      args: {
        type: "object",
        additionalProperties: false,
        required: ["remote"],
        properties: {
          remote: { type: "string", description: "a registered remote key" },
          base: { type: "string", description: "start point; defaults to origin/main" },
          branch: { type: "string", description: "task branch; defaults to winch/<item-id>" },
          force: { type: "boolean", description: "discard an uncommitted tree when moving it" },
        },
      },
    },
    check: {
      class: "read",
      network: true,
      summary: "does the base exist on the remote",
      args: {
        type: "object",
        additionalProperties: false,
        properties: {
          timeoutMs: { type: "integer", description: "git timeout in milliseconds; defaults to 30000" },
        },
      },
    },
    checkout: {
      class: "prepare",
      network: true,
      summary: "clone or fetch, then add the worktree",
      args: {
        type: "object",
        additionalProperties: false,
        properties: {
          force: { type: "boolean", description: "discard an uncommitted tree and recreate from the base" },
          timeoutMs: { type: "integer", description: "git timeout in milliseconds; defaults to 180000" },
        },
      },
    },
    read: {
      class: "read",
      network: false,
      summary: "this item's row",
      args: { type: "object", additionalProperties: false, properties: {} },
    },
    list: {
      class: "read",
      network: false,
      summary: "every row, with disk truth",
      args: {
        type: "object",
        additionalProperties: false,
        properties: {
          storyId: { type: "string", description: "narrow to tasks under this story" },
          epicId: { type: "string", description: "narrow to tasks under this epic" },
          itemId: { type: "string", description: "narrow to one item" },
        },
      },
    },
    prune: {
      class: "admin",
      network: false,
      summary: "delete idle clones",
      args: {
        type: "object",
        additionalProperties: false,
        properties: {
          dryRun: { type: "boolean", description: "report the decision without deleting" },
          olderThanMs: { type: "integer", description: "only clones idle at least this long" },
          force: { type: "boolean", description: "delete clones holding unpushed branches too" },
        },
      },
    },
    remote_add: {
      class: "admin",
      network: false,
      summary: "register a URL for later binds",
      args: {
        type: "object",
        additionalProperties: false,
        required: ["remote"],
        properties: {
          remote: { type: "string", description: "repository URL or local path to register" },
        },
      },
    },
  },
};

export { actions } from "./actions.js";
export { runRepo as cli } from "./cli.js";

export function createRepoLayer({ core, workspace, defaultRepoRoot }) {
  const { db, now, appendEvent, jsonIn } = core;

  // The worktree is keyed to the workspace that holds it, so a task lookup goes
  // through the directory row. `git_dir` comes from the repository's own row and
  // moves only with it, never with the config in force at creation.
  function get(itemId) {
    return db.prepare(`
      SELECT c.*, w.item_id AS item_id, r.git_dir AS git_dir
        FROM repo_checkouts c
        JOIN workspaces w ON w.id = c.workspace_id
        JOIN repos r ON r.id = c.repo_id
       WHERE w.item_id = ?
    `).get(itemId) ?? null;
  }

  function getRepo(id) {
    return db.prepare("SELECT * FROM repos WHERE id=?").get(id) ?? null;
  }

  const { adoptable, adopt } = createAdoption({ db, appendEvent, getRepo });
  const settings = createRepoSettings({ db, jsonIn, defaultRepoRoot });
  const scope = createRepoScope({ db, workspace, settings });
  const remotes = createRepoRemotes({ db, now, settings, getRepo, adoptable });
  const bind = createRepoBind({ db, now, appendEvent, settings, scope, remotes, get, getRepo });
  const checkout = createRepoCheckout({ db, now, settings, scope, get, getRepo, adopt });
  const reads = createRepoReads({ db, scope, adoptable });
  const maintenance = createRepoMaintenance({ db, now, appendEvent, get });

  // No state change here, so a wake cannot resurrect a capability that is off
  // and a read never provisions.
  function ensure(itemId) {
    return get(itemId);
  }

  // `capability provision` creates a layer the item is missing; a checkout is
  // made by `capability repo checkout` because it needs the network. Saying so
  // beats returning the row and looking like it did something.
  function provision() {
    throw new Error("repo: has no provision step — use `winch capability repo checkout`");
  }

  return {
    get, getRepo, adoptable,
    taskIds: scope.taskIds,
    bind: bind.bind, bindScope: bind.bindScope,
    ensure, provision,
    read: reads.read, list: reads.list,
    checkout: checkout.checkout, checkoutScope: checkout.checkoutScope,
    checkScope: checkout.checkScope, probe: checkout.probe,
    remoteAdd: remotes.remoteAdd, remoteList: remotes.remoteList,
    drain: maintenance.drain, promote: maintenance.promote,
    drop: maintenance.drop, closedActive: maintenance.closedActive,
    prune: maintenance.prune,
    validate: settings.validate, repoRoot: settings.repoRoot,
  };
}
