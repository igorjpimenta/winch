# `repo`

**Promise.** Every task gets a git worktree of a repository it was pointed at —
one bare clone per repository, one worktree per workspace, and a read that
answers where the code is without touching the network.

## At a glance

| | |
|---|---|
| appears on | tasks |
| layer table | `repo_checkouts` — one row per workspace |
| shared table | `repos` — one row per repository, outliving every task |
| requires | `workspace` |
| settings | `repoRoot` |
| satisfied by | `backlog_capability_bind bind` then `backlog_capability_prepare checkout` |
| network | `checkout` (clone, fetch), `check` (`ls-remote`); never a read |
| shared contract | [capabilities](../README.md) |

## Lifecycle

```mermaid
stateDiagram-v2
  [*] --> bound: bind writes both rows, no clone
  bound --> ready: checkout clones and adds the worktree
  bound --> failed: checkout fails
  failed --> ready: checkout retried
  ready --> ready: checkout on a clean tree fetches only
  ready --> [*]: item closed, worktree removed, clone kept
```

### The two tables

A repository outlives the task that first used it, so the clone and its
assignment are separate rows.

| `repos` | meaning |
|---|---|
| `id` | the canonical key: `host/path`, or an absolute path for a local repository |
| `url` | what the operator typed; the only thing handed to `git clone` |
| `git_dir` | `<repoRoot>/<slug>.git`, shared by every task |
| `state` | `bound`, `ready`, `failed` — the last clone or fetch |
| `error` | the first line of git's stderr when `state` is `failed` |
| `last_fetch_at` | when the clone last reached the host |

| `repo_checkouts` | meaning |
|---|---|
| `id` | the row's own id; nothing joins on it |
| `workspace_id` | the directory that holds the worktree; unique, cascades from `workspaces` |
| `repo_id` | the shared clone this worktree belongs to |
| `path` | `<workspace.path>/repos/<slug>` |
| `branch` | `winch/<item-id>` unless `--branch` says otherwise |
| `base` | the start point, `main` unless `--base` says otherwise |
| `state` | `bound`, `ready`, `failed` — the last checkout winch ran |
| `error` | the sentence the operator reads; never a stack |

`exists` is not a column: every read stats the directory. A clone removed out of
band therefore shows `state: ready, exists: false`, and the next `checkout`
clones it again instead of trusting the row.

### What a checkout does

```mermaid
flowchart LR
  A["capability repo checkout"] --> B{"clone exists?"}
  B -->|no| C["git clone --bare"]
  B -->|yes| D["git fetch --prune"]
  C --> D
  D --> E["worktree add -b winch/ID origin/BASE"]
  E --> F["checkout state: ready<br/>repos state: ready"]
  D -.->|failure| X["state: failed<br/>error: first stderr line"]
```

The fetch refspec is deliberately `+refs/heads/*:refs/remotes/origin/*`, and the
worktree starts from `origin/<base>`: with a heads-to-heads refspec and
`--prune`, one task's fetch would delete the branch of every other task on the
same clone. Local heads belong to tasks; only tracking refs belong to the
network.

### Adoption

A repository bound by absolute path is the same repository once its source gains
a network remote, and `checkout` treats it that way: it asks the source for
`origin` and, when that is the only remote, rewrites the identity in place — the
row's key, its url and the clone's `origin`. Checkouts follow through
`ON UPDATE CASCADE`, and the clone, its objects and every worktree stay put, so
an unpushed `winch/*` branch survives.

| refused when | because |
|---|---|
| the source has `origin` and `upstream` | a fork question, not a rename |
| the source has no `origin` | nothing to adopt |
| the identity already has a row | merging two clones would orphan one |

Nothing is adopted by a read: `show`, `list` and the wake only report
`adoptable`.

## Settings

| setting | default | meaning | refused when |
|---|---|---|---|
| `repoRoot` | `<db dir>/repos` | where the shared bare clones live | empty, not a string, or not absolute |

The root is deployment state on the capability row, not an environment
variable. It is read when a clone is created; an existing `git_dir` is never
relocated.

## Surfaces

One table for every way to reach the capability, so "can an agent do this?" is
answered without reading two sections. Declaration and enforcement are the
shared MCP contract ([capabilities](../README.md#declaring-a-need));
the rows below are what is specific to `repo`.

| surface | call | does | access | network |
|---|---|---|---|---|
| CLI | `winch capability repo remote add --remote URL` | records a repository before any task exists | write | no |
| CLI | `winch capability repo remote list` | every clone: `exists`, checkouts, unpushed branches, `adoptable` | read | no |
| CLI | `winch capability repo bind --item ID --remote URL\|KEY [--base B] [--branch N]` | writes both rows; never clones | write | no |
| CLI | `winch capability repo bind --story\|--epic ID …` | the same for a whole slice | write | no |
| CLI | `winch capability repo check --item\|--story\|--epic ID` | resolves the remote and base with `ls-remote` | read | yes |
| CLI | `winch capability repo checkout --item\|--story\|--epic ID [--force]` | the only thing that clones | write | yes |
| CLI | `winch capability repo show --item ID` | the same read the wake uses | read | no |
| CLI | `winch capability repo list [--item\|--story\|--epic ID] [--remote KEY]` | per item: disk truth, `dirty`, unpushed branches, `adoptable` | read | no |
| CLI | `winch capability repo prune [--older-than-ms N] [--dry-run] [--force]` | deletes clones nothing points at | write | no |
| MCP tool | `backlog_capability_read({ name: "repo", itemId })` | this item's data block | read | no |
| MCP tool | `backlog_capability_read` verb `read` / `list` / `check` | row, rows with disk truth, remote base probe | read | `check` only |
| MCP tool | `backlog_capability_describe({ capability: "repo"[, verb] })` | verbs, or one verb's `args` JSON Schema | read | no |
| MCP tool | `backlog_capability_bind` verb `bind` | same as CLI bind, remote key only | write | no |
| MCP tool | `backlog_capability_prepare` verb `checkout` | same as CLI checkout; requires the item assigned to the caller | write | yes |
| MCP tool (GitHub plugin) | `backlog_capability_prepare` verbs `create`, `push`, `pr_open`, `sync` | REST repo create + bind/checkout, token HTTPS push, idempotent PR open/review attach, PR outcome sync | prepare | yes |
| MCP tool | `backlog_capability_admin` verbs `prune`, `remote_add` | deployment-wide | write | no |
| MCP tool | `backlog_capability_list()` | names, `verbs`, `summary`, `satisfiedBy` | read | no |
| MCP, at plan time | `backlog_plan` / `backlog_append` with `capabilities: ["repo"]` | records the declaration, allocates nothing | write | no |
| MCP, at assign | `backlog_assign` | refuses `ready` while the declaration is unmet | gate | no |
| HTTP | `GET /capabilities/repo?item=TASK-…` | the same block as `backlog_capability_read` | read | no |
| HTTP | `GET /capabilities` | the same list as `backlog_capability_list` | read | no |

Core `checkout` and `check` spend network; over MCP they are
`backlog_capability_prepare checkout` and the read-class
`backlog_capability_read check`; profiles without `prepare` can still probe.
The GitHub plugin's `create`, `push`, `pr_open`, and `sync` are additional
network `prepare` verbs when the plugin is loaded.

Every verb declares `risk` metadata for the ask-approval risk gate: `bind` and
`checkout` require human review only with `force: true`, `prune` requires it
unless `dryRun: true`, and reads, `remote add` and the GitHub plugin prepare
verbs declare `humanReview: false`.

`checkout` runs with `GIT_TERMINAL_PROMPT=0`, so a missing credential is a
failure rather than a hang; it retries twice on the `.git/worktrees` lock two
concurrent tasks can contend for, and exits non-zero if any item in scope
failed.

### On a repeat

| command | second run |
|---|---|
| `bind`, same remote, base and branch | writes nothing, leaves `state` alone |
| `bind` that moves a tree with uncommitted changes | refuses; `--force` discards |
| `checkout` on a clean worktree | fetches, leaves the tree and its commits alone |
| `checkout` on a path remote whose source learned an origin | adopts in place; tree and branches stay |
| `checkout` on a worktree with uncommitted or untracked files | refuses; `--force` discards |
| `checkout --force` | removes and recreates from `origin/<base>` |
| `prune` on a clone holding unpushed `winch/*` branches | keeps it, names the branches |
| `prune --dry-run` | reports the same decision, deletes nothing |

A dirty tree is refused rather than reset: the agent's uncommitted work is the
one thing this capability cannot reconstruct.

## Reading it

```json
{ "name": "repo", "itemId": "TASK-…", "enabled": true,
  "data": { "remote": "github.com/acme/site", "key": "github.com/acme/site",
            "base": "main", "branch": "winch/TASK-…", "path": "/…/TASK-…/repos/acme-site",
            "state": "ready", "since": 1796961805987, "exists": true, "error": null } }
```

| field | meaning |
|---|---|
| `remote` | the clone URL with any credential stripped |
| `key` | the canonical identity the rows are joined on |
| `base`, `branch` | the start point and the task's own branch |
| `path` | absolute worktree path |
| `state` | `bound`, `ready` or `failed`; the last checkout winch ran |
| `since` | when the row last changed |
| `exists` | a `stat` of `<path>/.git` — the only live truth |
| `error` | the operator sentence behind a `failed` state |

The wake carries the name only; an adapter fetches the read (or
`GET /capabilities/repo?item=…`) and puts the worktree, branch and base into the
session context, falling back to the workspace and saying why when there is no
tree.

When the GitHub plugin is loaded, the same `data` block also carries the
plugin's local-only `github` block (connection/disabled state, `github.com`
owner/repo, latest PR row and last sync time); it never calls the network on a
read. See [plugins/server/github/winch/README.md](../../../plugins/server/github/winch/README.md).

## Failures

| you see | cause | what to do |
|---|---|---|
| `has uncommitted changes in …` | the tree holds work winch cannot rebuild | commit it, or `--force` to discard |
| `state: ready, exists: false` | the clone or tree was deleted out of band | the next `checkout` clones and adds it |
| `prune` keeps a clone | a `winch/*` branch exists on no remote | push it, or `--force` to accept the loss |
| `unmet: "unbound"` | declared, but `bind`/`checkout` has not run | the normal state between plan and operator |
| `unmet: "requires"` | `workspace` is off while `repo` is on | enable `workspace`; the directory owns the tree |
| `repo needs git >=2.20.0 on PATH` | the enable preflight found no usable git | install git 2.20+; the floor is anchored on `worktree list --porcelain` (git 2.7) with headroom for modern credential and config handling |
| `… is ambiguous` on adoption | the source has more than one remote | bind the network remote by hand |
| `checkout` fails with a lock error | another task is adding a worktree | retried twice; run it again if it still fails |
| a credential prompt replaced by a failure | `GIT_TERMINAL_PROMPT=0` | fix the credential for the host and retry |

## Boundaries

- No push, no branch creation on the remote and no PR in core: the optional
  GitHub plugin `@igorjpimenta/winch-github` extends this capability with
  `push`, `pr_open` and `sync` (all `prepare`) plus the local-only `github`
  block in this capability's read. There is no separate `github` capability
  and no release verb. The task's branch is `winch/<item-id>`.
- No clone on claim, on task create, or inside a read.
- One worktree per workspace; the path is stored with the checkout rather
  than re-derived, so the identity can move under it.
- `prune` never decides that unpushed work is expendable; `--force` does, and it
  says so.
- Switching the capability off stops new binds and keeps announcing the rows it
  has; nothing is deleted.
- Closing a task removes its worktree before the workspace directory goes, and
  leaves the shared clone — and the task's branch — in place.

## In the code

| file | holds |
|---|---|
| `src/capabilities/repo/index.js` | `meta` and the layer assembly |
| `src/capabilities/repo/cli.js` | `winch capability repo` command handler |
| `src/capabilities/repo/actions.js` | one handler per declared verb |
| `src/capabilities/repo/settings.js` | config, `repoRoot`, clone directory, `validate` |
| `src/capabilities/repo/scope.js` | task selection (`item`/`story`/`epic`), workspace ownership |
| `src/capabilities/repo/remotes.js` | remote registration and listing |
| `src/capabilities/repo/bind.js` | `bind` and its bulk scope |
| `src/capabilities/repo/checkout.js` | `checkout`, its remote probe, and their bulk scopes |
| `src/capabilities/repo/reads.js` | `read` and `list` |
| `src/capabilities/repo/maintenance.js` | `drain`, `promote`, `drop`, close sweep, `prune` |
| `src/capabilities/repo/remote.js` | canonical key, URL validation, credential stripping |
| `src/capabilities/repo/git.js` | subprocess calls: clone, fetch, worktree, state, unpushed |
| `src/capabilities/repo/adoption.js` | the in-place identity rewrite |
| `test/unit/src/capabilities/repo/index.test.js` | real bare repositories: bind, checkout, adoption, prune |
