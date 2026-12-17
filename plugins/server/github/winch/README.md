# `@igorjpimenta/winch-github`

**Promise.** An optional winch plugin that extends the core `repo` capability
for `github.com` repositories: REST `create` with bind/worktree checkout,
token-authenticated HTTPS `push`, idempotent `pr_open` with automatic
review/HITL attachment, and `sync` plus a leased background poll that applies
merged and closed-unmerged PR outcomes. Every GitHub operation runs through
the plugin; `gh` is not required or invoked.

## Install and enable

The plugin is loaded only from the fixed manifest `~/.winch/plugins.json`.
Each entry maps a package name or absolute path to the exact CalVer version
winch must load; ranges and dist-tags are refused.

```sh
npm install --prefix ~/.winch @igorjpimenta/winch-github@2026.12.16-beta.1
```

```json
{
  "plugins": {
    "@igorjpimenta/winch-github": "2026.12.16-beta.1"
  }
}
```

Every process that loads the plugin requires the same core version as the
plugin's exact `@igorjpimenta/winch` dependency. Run `winch doctor` to inspect
pins, installed/exported versions, core compatibility and disabled state;
`winch doctor --fix` installs missing or mismatched npm entries at the exact
pinned version into `~/.winch`. It never edits the manifest or installs core,
and absolute-path entries are reported as `manual-path`.

## Environment

| variable | when | rule |
|---|---|---|
| `WINCH_GITHUB_TOKEN_KEY` | whenever the plugin is enabled | 32 random bytes as 64 hex characters or standard base64. Missing/malformed disables only the plugin (`token_key_missing`/`token_key_invalid`); winch keeps running and never invents a fallback key |
| `WINCH_GITHUB_POLL_MS` | optional | positive integer milliseconds, default `60000`; `0` disables the background poll loop; invalid or negative refuses startup while the plugin is enabled |

`github.com` is the only supported host in v1. The credential payload — access
token, refresh token (when issued), expiry timestamps, scope and token type — is
stored only as AES-256-GCM ciphertext bound to the host via AAD
`winch-github-token:v1:<host>` with a fresh 96-bit IV per write. No stored token
means enabled but unauthenticated (`connected: false, disabled: false`); a
missing key, changed key, undecryptable ciphertext, invalidated/expired
unrefreshable token or GitHub `401` disables the plugin without refusing winch
startup.

## Login, status, logout

```sh
winch plugins github login [--no-open]
winch plugins github status
winch plugins github logout [--host github.com]
```

`login` uses the GitHub OAuth device flow only, with the winch-owned OAuth App
client id (`Ov23lib5oh6nQrYI2HhJ`): it requests a device code, prints
`https://github.com/login/device` and the one-time user code (scope
`repo read:user`), opens the browser unless `--no-open`, polls until the user
authorizes the device, resolves the account login when available, and stores
the encrypted credential payload. When the app issues expiring tokens, login
stores the refresh token and expiry timestamps; API actions and the poller
refresh within 5 minutes of access-token expiry via `grant_type=refresh_token`
with the client id and refresh token (no client secret), persist the rotated
pair encrypted under a SQLite lease, retry REST calls once on `401` after a
refresh, and invalidate with `token_expired`, `refresh_token_expired` or
`refresh_token_rejected` when re-login is required. Transient refresh failures
leave stored credentials in place for retry.
`status` prints JSON with plugin versions, connection/disabled state, account
login, key fingerprint, expiry timestamps, refresh-token presence, poll lease
and repository cursors; it never prints a token, refresh token, ciphertext or
key. `logout` deletes the host row and returns `{ host, loggedOut }`; other
hosts are refused.

## Repo verbs and read block

The plugin adds four `prepare` verbs to the existing `repo` capability — there
is no separate `github` capability and no standalone GitHub CLI for verbs:

| verb | behavior |
|---|---|
| `create` | creates a repository with `POST /user/repos` or `POST /orgs/{owner}/repos` (defaults: `private: true`, `auto_init: true`, `checkout: true`; optional `description`), refuses a task that is already bound before calling GitHub, registers and binds the canonical `github.com/<owner>/<repo>` remote using the API `default_branch`, then checks out the task worktree with the token in git's ephemeral `GIT_CONFIG_COUNT` header env (no `gh`, no credential helper, no token in URLs/argv/errors). `checkout: false` stops after bind; `auto_init: false` requires `checkout: false`. A REST `401` refreshes once and retries, then invalidates with `token_rejected` |
| `push` | pushes `HEAD:refs/heads/<branch>` to `https://github.com/<owner>/<repo>.git`; the token rides only in the child git environment's ephemeral config header (`GIT_CONFIG_COUNT`/`KEY`/`VALUE`), never argv, config files, URLs or errors. No `--force` exists in v1 |
| `pr_open` | requires the remote branch to already exist (it never pushes); rejects caller `Backlog:`/`Backlog-Task:` marker lines, appends canonical markers, finds/updates an existing open PR for the branch or creates one, upserts the PR row and attaches the `pr` artifact through core `attachArtifact` (idempotent HITL review child) |
| `sync` | immediately syncs the task's bound GitHub repo through the shared REST cursor/outcome core, without requiring a local worktree or the poll lease |

When the plugin is loaded, `backlog_capability_read({ name: "repo", itemId })`
and `GET /capabilities/repo?item=…` add a local-only `github` block:

```json
{
  "connected": true,
  "host": "github.com",
  "owner": "acme",
  "repo": "site",
  "pr": { "number": 42, "url": "https://github.com/acme/site/pull/42",
          "state": "OPEN", "head": "winch/TASK-…", "base": "main",
          "updatedAt": 1796961805987 },
  "lastSyncedAt": 1796961805987,
  "disabled": false,
  "reason": null
}
```

The read uses only plugin tables and local repo state; it never calls GitHub,
creates rows or triggers sync.

## Background polling and outcomes

Long-lived servers (`serve --mcp stdio`, `serve --mcp http`, `webhook serve`)
start the plugin's `github.sync` server task after listening; one-shot commands
never start it. A SQLite lease in `github_poll_leases` keeps one leader across
processes; the same table holds a `token_refresh:<host>` lease so refresh-token
rotation is serialized across processes. The leader renews on each tick and
runs an immediate sync on acquisition. Polling skips API work while disabled or
unauthenticated, and `WINCH_GITHUB_POLL_MS=0` starts no loop. REST closed-PR
pages are read newest first with a per-repo `updated_at` cursor and 60-second
overlap; `403`/`429` persist backoff from `Retry-After`/reset headers without
advancing the cursor; expiring tokens refresh before a tick and rejected
refresh credentials disable the plugin; `401` invalidates the token. Applied
outcomes close merged tasks/HITL children and cascade ready parents, or reopen
closed-unmerged tasks per the core rules. No tag, epic release, `Release:`
marker or `release.shipped` event exists in v1.

## Failures and boundaries

- Manifest shape, exact pin, installed/exported version, core-version,
  registration-contract or migration-ledger failures refuse startup before
  the store opens.
- Credential failures disable only this plugin: `repo` remains registered and
  core `repo` verbs keep working; `create`/`push`/`pr_open`/`sync` refuse
  `plugin disabled: <reason>`; the read reports `disabled: true, reason`.
- `login` refuses a missing/invalid key before opening the store; device-flow
  authorization denial/expiry and provider errors exit 1 without storing a
  token. Expired access tokens refresh transparently with a valid refresh token;
  rejected or expired refresh credentials disable only the plugin and require
  `winch plugins github login`.
- Out of scope in v1: GitHub Enterprise/multi-host, webhook receiver,
  release/tag automation, per-agent tokens, and CLI mirrors of the verbs.

## Files

| file | holds |
|---|---|
| `index.js` | plugin export, version/core check, registration and `diagnose` |
| `schema.js` | Drizzle schema for the `github_*` tables |
| `drizzle.config.js` | drizzle-kit config generating `.migrations/` from `schema.js` |
| `.migrations/` | generated SQL, `meta/_journal.json` and snapshots |
| `migrations.js` | reads the `.migrations` journal into ordered migrations for the core runner |
| `tokens.js` | key parsing, AES-256-GCM encryption, token rows, refresh leases and credential state |
| `oauth.js` | device code flow, token polling, refresh-token rotation, account lookup and login |
| `cli.js` | `winch plugins github login\|status\|logout` |
| `repo-extension.js` | verb schemas/actions and the `github` read extension |
| `repo-create.js` | REST repository create, bind and token-authenticated checkout |
| `git-push.js` | token-env HTTPS git push and redaction |
| `pr.js` | REST PR lookup/create/update, markers, PR rows and artifact attach |
| `sync.js` | REST closed-PR sync, cursor/backoff and merge/close outcomes |
| `poll.js` | server task, SQLite lease and poll cycles |
| `core.js` | the sole `@igorjpimenta/winch` public-root import |
