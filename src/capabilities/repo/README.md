# `repo`

A capability that gives a task a checkout of a remote: one row per task, one
directory inside the workspace, and a read that answers where the code is
without touching the network.

| setting | default | meaning |
|---|---|---|
| — | — | repo takes no settings; binding is per task |

| column | meaning |
|---|---|
| `item_id` | the task; primary key, one row per task, cascades from `items` |
| `remote` | the URL or absolute path given to `git clone`, verbatim |
| `base` | the branch cloned; `main` unless `--base` says otherwise |
| `path` | `<workspace.path>/repos/default`, computed once at bind |
| `state` | `bound`, `ready` or `failed` — the last checkout **winch** ran |
| `error` | the first line of git's stderr when `state` is `failed` |
| `created_at`, `updated_at` | row timestamps; `updated_at` is reported as `since` |

```mermaid
flowchart LR
  B["repo bind --item T"] --> R["row: bound<br/>path = ws/repos/default"]
  R --> C{"repo checkout?"}
  C -->|yes| K["clone --branch base"]
  K -->|ok| Y["state: ready"]
  K -->|fails| F["state: failed<br/>error: one line"]
  C -->|no| A["agent clones itself<br/>into data.path"]
  A --> X["exists: true"]
  Y --> X
```

## The dependency

`repo` requires `workspace`, and the dependency is structural: the checkout
lives at `<workspace.path>/repos/default`, and `workspace.drop` removes the
whole directory. The registry therefore refuses to enable `repo` while
`workspace` is off, refuses to disable `workspace` while `repo` is on, and
reports `repo` as off whenever the dependency is unmet. A bound task keeps
being announced after the capability is switched off — that is the draining
contract, expressed without a second state column.

## Bind, checkout, read

- **`winch repo bind --item ID --remote URL [--base B]`** writes the row and
  the path. It never clones: bind is a local write, so it cannot fail on the
  network or a credential prompt.
- **`winch repo checkout --item ID`** is the only thing that runs git. It
  clones with `--branch <base> --single-branch`, or fetches when the checkout
  is already there, and records `ready`/`failed`. Git runs with
  `GIT_TERMINAL_PROMPT=0`, so a missing credential is a failure, not a hang.
- **`repo show --item ID`** is the same read the wake uses: `remote`, `base`,
  `path`, `state`, `since`, `exists`, `error`.

`exists` is a stat of `<path>/.git`, which makes it the only live truth: an
agent that clones the remote itself needs no write, and the next read sees the
checkout. `state` only explains what winch last did.

## What it deliberately does not do

- No push, no branch creation, no PR: that is the `github` capability's phase.
  The agent commits on `winch/<item-id>` and pushes with its own credentials.
- No clone on claim, on task create, or inside a read. A read that cloned would
  turn a wake into a network call with a timeout.
- No second repo per task. One row, one path; multi-repo is a later migration.
