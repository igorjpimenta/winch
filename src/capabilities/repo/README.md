# `repo`

A capability that gives a task a worktree of a remote: one bare clone per
repository, one worktree per task, and a read that answers where the code is
without touching the network.

| setting | default | meaning |
|---|---|---|
| `repoRoot` | `<db dir>/repos` | where the shared bare clones live; absolute, validated on write |

Two tables, because a repository outlives the task that first used it:

| `repos` | meaning |
|---|---|
| `id` | the canonical key: `host/path`, or an absolute path for a local repository |
| `url` | what the operator typed; the only thing handed to `git clone` |
| `git_dir` | `<repoRoot>/<slug>.git`, a bare clone shared by every task |
| `state` | `bound`, `ready`, `failed` — the last sync winch ran |
| `error` | the first line of git's stderr when `state` is `failed` |
| `last_fetch_at` | when the clone last reached the host |

`exists` is not a column: every read that returns a repo stats `<git_dir>/HEAD`.
A clone deleted out of band therefore shows `state: ready, exists: false`, and
the next `checkout` clones it again instead of trusting the row.

| `repo_checkouts` (the layer) | meaning |
|---|---|
| `id` | the row's own id; nothing joins on it |
| `workspace_id` | the workspace directory that holds the worktree; unique, cascades from `workspaces` |
| `repo_id` | the shared clone this worktree belongs to |
| `path` | `<workspace.path>/repos/<slug>` |
| `branch` | `winch/<item-id>` unless `--branch` says otherwise |
| `base` | the start point, `main` unless `--base` says otherwise |
| `state` | `bound`, `ready`, `failed` — the last checkout **winch** ran |
| `error` | the sentence the operator reads; never a stack |

```mermaid
flowchart TD
  B["repo bind --item T --remote R"] --> M{"remote key exists?"}
  M -->|no| NR["repos row: url, git_dir, bound"]
  M -->|yes| ER["reuse the clone"]
  NR --> C["repo_checkouts row: path, branch, base, bound"]
  ER --> C
  C --> K["repo checkout --item T"]
  K --> F["fetch origin<br/>refs/heads/* = refs/remotes/origin/*"]
  F --> W["worktree add -b winch/T path origin/base"]
  W --> S["state: ready"]
```

## The jobs

The verbs answer these, in this order: the slice first, then the task, then
the retry, then the cleanup.

| job (outcome, not mechanism) | actor | served by |
|---|---|---|
| a woken agent spends its first token working, not orienting | agent | `sessionContext` puts the worktree, branch and base in the wake |
| one task's work cannot corrupt or block another's | operator | one clone, one worktree and one branch per task |
| one source of truth for where the code is | operator | `bind` records it; `remote add` records it before any task exists |
| a missing tree costs a warning, never a wake | deployment | the adapter falls back to the workspace and says why |
| disk does not grow with every task ever run | deployment | the sweep, and `prune` |
| the switch is safe mid-flight | deployment | `drain`/`promote` are no-ops; off stops new binds only |
| the finished work is still somewhere | operator, reviewer | `prune` refuses a clone whose branches no remote has |
| every task in a slice is bound in one action | operator | `bind --story`, `bind --epic` |
| a repeated command destroys nothing | operator | see "What a repeat does" |
| know the remote resolves before an agent does | operator | `check` (network, explicitly) |
| where is everyone | operator | `list` |

## Declaring it on a task

A planner does not bind; it declares. `backlog_plan` (and `backlog_append`)
accept `capabilities: ["repo"]` on a story — where it defaults onto the story's
tasks — or on a single task. The row lands in `item_capabilities` and nothing
else happens: no clone, no fetch, no worktree, no network. Declaring twice is a
no-op.

Readiness is where the declaration is enforced. `backlog_assign` refuses to
move the task to `ready` while `repo` is `off`, while `workspace` is off (its
`requires`), or while the checkout is not `ready`; the error names the task's
declaration and this capability's `satisfiedBy` — bind a remote, then check it
out. A task born `ready` (append with `assigned`) is refused the same way,
before the write commits, so no path produces a ready task with no worktree.

"What can I declare" is answered by data, not prose: `backlog_capability_list`
returns `summary`, `appliesTo` and `satisfiedBy` for each capability, and
`backlog_capability_read` on a declared, unbound task answers `declared: true,
satisfied: false, unmet: "unbound"`. The whole MCP surface is collected in the
next section.

## The MCP surface

`repo` has no MCP verb of its own: binding, checking and checking out spend
network and touch the disk, so they stay operator commands. What a planner and a
receiver use is the capability contract:

| tool | what `repo` means there |
|---|---|
| `backlog_capability_list` | the names to declare from — `repo` with its `summary`, `appliesTo: ["task"]` and `satisfiedBy`; a capability that is off is still listed, so "off" reads differently from "unknown" |
| `backlog_plan`, `backlog_append` | `capabilities: ["repo"]` on a story, inherited by its tasks, or on a single task; writes `item_capabilities` and nothing else |
| `backlog_assign` | refuses to reach `ready` while `repo` or `workspace` is off, or while the checkout is not `ready`; the error names the `satisfiedBy` verb |
| `backlog_read` | on an item: `capabilities` (still announced), `capabilities_declared`, `capabilities_missing` |
| `backlog_capability_read` | `declared`, `satisfied`, `unmet`, plus this capability's data block — `remote`, `branch`, `path`, `state`, `exists` |

Two conditions come back as warnings rather than refusals, and the write still
stands: `capability_unmet` from `backlog_plan` when a declared capability this
deployment can never serve would otherwise reach `ready`, and `no_route` when no
dispatch subscription can wake the assignee.

An adapter does not call MCP to place the session. It gets the capability *names*
in the wake payload and reads the data over `GET /capabilities/repo?item=ID` with
the dispatch bearer — the same block `backlog_capability_read` returns.

One name collision is worth knowing: the `capabilities` argument on
`backlog_read` and `backlog_claim` is the set of capability *tags* an agent
offers to the ready queue, not a declaration. A task declares `repo`; an agent
offers whatever it can serve.

## One clone, many worktrees

`repo checkout` ensures the shared clone exists (`git clone --bare`), fetches
it, then adds a worktree on the task's own branch. Worktrees share the object
store, so the second task on a repository costs a fetch and a checkout, not a
clone.

The fetch refspec is deliberately `+refs/heads/*:refs/remotes/origin/*`, and
the worktree starts from `origin/<base>`: with a heads-to-heads refspec and
`--prune`, a fetch would delete the branch of every other task on the same
remote. Local heads belong to tasks; only tracking refs belong to the network.

## When the path learns a remote

A repository bound by absolute path is the same repository once its source
gains a network remote, and `checkout` treats it that way: it asks the source
for `origin`, and when that is the only remote it rewrites the identity in
place — the row's key, its url and the clone's `origin` — with every checkout
following through `ON UPDATE CASCADE`. The clone, its objects and every
worktree stay where they are, so an unpushed `winch/*` branch survives the
change; a rebind to the new URL would remove the tree first.

Nothing is adopted by a read: `show`, `list` and the wake only report
`adoptable`. A source with `origin` and `upstream` is left alone — that is a
fork question — and so is an identity that already has a row, because merging
two clones silently would orphan one of them.

## What a repeat does

Every verb is safe to run twice, which is what makes a retry a retry and not a
gamble:

| command | on a repeat |
|---|---|
| `bind` with the same remote, base and branch | writes nothing and leaves `state` alone |
| `bind` that moves a tree with uncommitted changes | refuses; `--force` discards |
| `checkout` on a clean worktree | fetches the clone, leaves the tree and its commits alone |
| `checkout` on a path remote whose source learned an origin | adopts the identity in place; the tree and its branches stay |
| `checkout` on a worktree with uncommitted or untracked files | refuses; `--force` discards |
| `checkout --force` | removes and recreates from `origin/<base>` |
| `prune` on a clone holding unpushed `winch/*` branches | keeps it and says which branches |
| `prune --dry-run` | reports the same decision, deletes nothing |

A dirty tree is refused rather than reset: the agent's uncommitted work is the
one thing this capability cannot reconstruct.

## Bind, checkout, read

- **`winch repo remote add --remote URL`** records a remote before any task
  exists; `repo remote list` shows the clones, whether each is still on disk
  (`exists`), their checkouts and any branch the network has not seen.
- **`winch repo bind --item ID --remote URL|KEY [--base B] [--branch N]`**
  writes both rows and never clones, so it cannot fail on the network or a
  credential prompt. `--remote` takes a URL or a key `remote add` recorded, and
  `--story`/`--epic` bind a whole slice in one action.
- **`winch repo check --item|--story|--epic ID`** resolves the remote and the
  base with `git ls-remote`, without cloning. It is the only verb that spends
  network on a question.
- **`winch repo checkout --item|--story|--epic ID [--force]`** is the only
  thing that clones. It runs with `GIT_TERMINAL_PROMPT=0`, so a missing
  credential is a failure, not a hang, retries twice on the `.git/worktrees`
  lock two concurrent tasks can contend for, and exits non-zero if any item in
  scope failed.
- **`winch repo show --item ID`** is the same read the wake uses: `remote`,
  `key`, `base`, `branch`, `path`, `state`, `since`, `exists`, `error`.
- **`winch repo list [--item|--story|--epic ID] [--remote KEY]`** is the plural
  read: per item, the disk truth (`exists`, `dirty`), the remote's unpushed
  branches, and `adoptable`/`adopt_to` when a path remote is about to become
  the network remote its source points at.

`exists` is a stat of `<path>/.git`, which makes it the only live truth: an
agent that creates the worktree itself needs no write, and the next read sees
it. `state` only explains what winch last did.

## Identities

A remote is `host/path`, lowercased host, trailing `/` and `.git` stripped, so
`https://github.com/acme/site.git`, `git@github.com:acme/site` and
`ssh://git@github.com/acme/site` are one row and one clone. An explicit port
is part of the key. A local repository keeps its exact absolute path — `x` and
`x.git` can be different repositories.

Whatever was pasted before the host is a credential, not an identity: it is
used for `git clone` and stripped everywhere the URL is shown — the read, the
ledger note, `remote list`. A token never reaches `repo show` or `item_events`.

## Draining, close, and what it does not do

Switching the capability off stops new binds; existing rows keep being
announced, and no tree is deleted. Closing a task removes its worktree
(`git worktree remove --force`, then `prune`) before the workspace directory
goes, and leaves the shared clone in place — including the task's branch,
which is now the only copy of that work until it is pushed.

- No push, no branch creation on the remote, no PR: that is the `github`
  capability's phase. The task's branch is `winch/<item-id>`.
- No clone on claim, on task create, or inside a read.
- No second repo per task; the worktree path is derived from the remote key.
- `prune` never decides that unpushed work is expendable; `--force` does, and
  it says so.
