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
npm install --prefix ~/.winch @igorjpimenta/winch-github@<installed-calver>
```

```json
{
  "plugins": {
    "@igorjpimenta/winch-github": "<installed-calver>"
  }
}
```

Every process that loads the plugin requires the same core version as the
plugin's exact `@igorjpimenta/winch` dependency. Run `winch doctor` to inspect
pins, installed/exported versions, core compatibility and disabled state;
`winch doctor --fix` installs missing or mismatched npm entries at the exact
pinned version into `~/.winch`. It never edits the manifest or installs core,
and absolute-path entries are reported as `manual-path`.

The package being loaded is not the same as the plugin being enabled for
GitHub operations. Credential state decides that: a missing or invalid key, a
missing token (fresh install, logout or denied login), an undecryptable or
invalidated token, and a rejected refresh all leave the plugin **disabled**
(`disabled: true`, with a machine-readable `reason`). Only a valid key with a
decryptable, non-invalidated stored token is connected and disabled false.
The package stays registered while disabled so `login`, `status`, `logout`
and `doctor` can repair it; GitHub verbs refuse and the `github` read reports
the disabled state.

```mermaid
flowchart LR
  A["Manifest lists plugin at exact pin"] --> B{"Manifest, pin, core version and migrations valid?"}
  B -->|no| X["Startup refused before the store opens"]
  B -->|yes| C["Plugin loaded: repo verbs, github read, CLI and task registered"]
  C --> D{"WINCH_GITHUB_TOKEN_KEY valid?"}
  D -->|no| E["disabled: true<br/>reason: token_key_missing or token_key_invalid"]
  D -->|yes| F{"Stored github.com token row?"}
  F -->|no| G["disabled: true<br/>reason: unauthenticated"]
  F -->|yes| H{"Decrypts with current key and not invalidated?"}
  H -->|no| I["disabled: true<br/>reason: token_undecryptable or invalidated reason"]
  H -->|yes| J["connected: true, disabled: false"]
  E --> K["winch plugins github login"]
  G --> K
  I --> K
  K --> L{"Device login succeeds?"}
  L -->|yes| M["Encrypted token row written<br/>next read, action or poll re-evaluates"]
  L -->|no| N["No row written; plugin stays disabled"]
  M --> J
```

## Environment

| variable | when | rule |
|---|---|---|
| `WINCH_GITHUB_TOKEN_KEY` | whenever the plugin is loaded | 32 random bytes as 64 hex characters or standard base64 — env custody. When set and valid it wins outright; when set and malformed the plugin disables (`token_key_invalid`) and never falls back to the keyring, so a typo cannot be silently masked |
| `WINCH_GITHUB_CUSTODY` | optional | `off` disables the keyring path entirely: with no `WINCH_GITHUB_TOKEN_KEY` the plugin disables (`token_key_missing`) instead of reading or creating a keyring entry. Intended for callers whose env is fully synthetic (tests, strict operators) |
| `WINCH_GITHUB_POLL_MS` | optional | positive integer milliseconds, default `60000`; `0` disables the background poll loop; invalid or negative refuses startup while the plugin is enabled |

## Key custody

The token is AES-256-GCM ciphertext; its encryption key must come from the
operator's custody, never from winch. Resolution order:

1. **Env custody** — `WINCH_GITHUB_TOKEN_KEY` set and valid: used as-is.
   Set and malformed: hard refusal (`token_key_invalid`), no keyring fallback.
2. **OS keyring** — no env key and `WINCH_GITHUB_CUSTODY` is not `off`:
   read the key from the platform store; on a miss, generate 32 random bytes
   and store them. Backends: macOS login Keychain (`security`, service
   `winch-github`, account `token-key`), Linux Secret Service (`secret-tool`,
   attribute `service=winch-github`), Windows DPAPI (CurrentUser-protected
   blob under `%APPDATA%\winch\keyring\token-key.bin`).
3. **Refusal** — no backend available (headless Linux without `secret-tool`,
   locked keychain, no desktop D-Bus session): the plugin disables with
   `token_key_missing` and the message names the missing dependency and the
   `WINCH_GITHUB_TOKEN_KEY` escape hatch. Winch keeps running.

`status` reports the resolved source in its `custody` field (`source: env` or
the keyring backend name, plus the reason/message when disabled). Every path
preserves the standing rule: winch never invents a fallback key — with keyring
custody the platform store does, and disabling custody (`off` or a missing
dependency) means the plugin stays off until the operator provides a key.

`github.com` is the only supported host in v1. The credential payload — access
token, refresh token (when issued), expiry timestamps, scope and token type — is
stored only as AES-256-GCM ciphertext bound to the host via AAD
`winch-github-token:v1:<host>` with a fresh 96-bit IV per write. No stored token
means disabled (`connected: false, disabled: true, reason: "unauthenticated"`);
a missing key, changed key, undecryptable ciphertext, invalidated/expired
unrefreshable token or GitHub `401` also disables the plugin without refusing
winch startup.

## Login, status, logout

```sh
winch plugins github login [--no-open] [--yes]
winch plugins github status
winch plugins github logout [--host github.com]
```

`login` asks a terminal y/n before issuing a fresh token when there is
nothing to recover — no stored row, or a row that is invalidated or expired
and unrefreshable. A connected host refuses with a pointer to `logout`
instead of re-authenticating. Non-interactive stdin (scripts, CI) refuses
unless `--yes` is passed. Answering yes (or passing `--yes`) continues into
the device flow described below; declining exits 1 with no token issued and
no GitHub request.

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
login, key fingerprint, custody source, expiry timestamps, refresh-token
presence, poll lease and repository cursors; it never prints a token, refresh
token, ciphertext or key. `logout` deletes the host row and returns
`{ host, loggedOut }`; the plugin is then disabled with reason
`unauthenticated` until a new login. Other hosts are refused.

```mermaid
flowchart LR
  A["winch plugins github login [--no-open]"] --> B{"Token key valid?"}
  B -->|no| X["Exit 1: plugin disabled: token_key_missing or token_key_invalid"]
  B -->|yes| C0{"Connected row to recover?"}
  C0 -->|yes| X0["Exit 1: already connected — run logout"]
  C0 -->|no| C1{"--yes, or terminal answers y?"}
  C1 -->|no or non-interactive| X1["Exit 1: no token issued"]
  C1 -->|yes| C["POST /login/device/code<br/>client_id + scope repo read:user"]
  C --> D["Print verification URL and one-time code"]
  D --> E["Poll POST /login/oauth/access_token<br/>grant_type device code"]
  E --> F{"Poll reply"}
  F -->|authorization_pending| E
  F -->|slow_down| E
  F -->|access_denied, expired_token or error| Y["Exit 1: no token row written"]
  F -->|access_token| G["GET /user for account login<br/>failure only warns"]
  G --> H["Write AES-256-GCM github_tokens row<br/>access token, refresh token, expiry"]
  H --> I["connected: true, disabled: false"]
  I --> J["Next API action, sync or poll cycle"]
  J --> K{"Within 5 minutes of access expiry?"}
  K -->|no| L["Use stored access token"]
  K -->|yes| M["Acquire token_refresh:github.com lease"]
  M --> N["POST /login/oauth/access_token<br/>grant_type refresh_token, no client secret"]
  N --> O{"Refresh reply"}
  O -->|access_token| P["Compare-and-swap rotated pair<br/>clear invalidation, release lease"]
  O -->|transient error| Q["Keep stored row for retry"]
  O -->|bad_refresh_token or access_denied| R["Invalidate row<br/>disabled: refresh_token_rejected"]
  P --> L
  L --> S["GitHub REST request"]
  S --> T{"HTTP 401?"}
  T -->|no| U["Return action result"]
  T -->|yes| V{"Already refreshed once for this call?"}
  V -->|no| M
  V -->|yes| W["Invalidate row with token_rejected<br/>disabled until new login"]
```

## Repo verbs and read block

The plugin adds four `prepare` verbs to the existing `repo` capability — there
is no separate `github` capability and no standalone GitHub CLI for verbs:

| verb | behavior |
|---|---|
| `create` | creates a repository with `POST /user/repos` or `POST /orgs/{owner}/repos` (defaults: `private: true`, `auto_init: true`, `checkout: true`; optional `description`), refuses a task that is already bound before calling GitHub, registers and binds the canonical `github.com/<owner>/<repo>` remote using the API `default_branch`, then checks out the task worktree with the token in git's ephemeral `GIT_CONFIG_COUNT` header env (no `gh`, no credential helper, no token in URLs/argv/errors). `checkout: false` stops after bind; `auto_init: false` requires `checkout: false`. A REST `401` refreshes once and retries, then invalidates with `token_rejected` |
| `push` | pushes `HEAD:refs/heads/<branch>` to `https://github.com/<owner>/<repo>.git`; the token rides only in the child git environment's ephemeral config header (`GIT_CONFIG_COUNT`/`KEY`/`VALUE`), never argv, config files, URLs or errors. No `--force` exists in v1 |
| `pr_open` | requires the remote branch to already exist (it never pushes); rejects caller `Backlog:`/`Backlog-Task:`/`Release:` marker lines; requires a non-empty Markdown `body` when creating a PR (what changed, why, how it was verified; follow the repository's PR template when present) and never appends winch item ids or markers; finds/updates an existing open PR for the branch or creates one, stores the epic/task link in `github_pull_requests` in winch's database, upserts the PR row and attaches the `pr` artifact through core `attachArtifact` (idempotent HITL review child) |
| `sync` | immediately syncs the task's bound GitHub repo through the shared REST cursor/outcome core, without requiring a local worktree or the poll lease |

All four verbs declare `risk: { humanReview: false }` for the ask-approval
risk gate: they prepare, push or open a PR, and v1 has no force-push or
destructive local option.

```mermaid
flowchart LR
  T["Task declared repo"] --> C["repo create<br/>POST /user/repos or /orgs/{owner}/repos"]
  C --> B["Bind canonical github.com/owner/repo<br/>base = API default_branch"]
  B --> CO["checkout worktree<br/>token in ephemeral GIT_CONFIG env"]
  CO --> P["push<br/>HEAD:refs/heads/branch"]
  P --> PR["pr_open<br/>find or update open PR, or create"]
  PR --> H["Upsert PR row, attach pr artifact<br/>and HITL review child"]
  H --> M{"PR outcome via sync or poll"}
  M -->|merged| S["Mark task and HITL child done<br/>cascade ready parents"]
  M -->|closed unmerged| R["Reopen task ready or backlog"]
  M -->|still open| O["Keep task in progress"]
```

When the plugin is disabled, core `repo` bind/checkout still work and the
GitHub extension is gated on credential state:

```mermaid
flowchart LR
  A["GitHub verb or read request"] --> B{"Credential state"}
  B -->|disabled| C["Verb refuses plugin disabled: reason<br/>Read reports disabled: true, reason"]
  B -->|connected| D{"Item owned by caller and args valid?"}
  D -->|no| E["Reject before network"]
  D -->|yes| F["Run create, push, pr_open or sync"]
  G["Core repo bind / checkout / read"] --> H["Always available; core repo is not disabled"]
```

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
runs an immediate sync on acquisition. Polling skips API work while disabled
(including unauthenticated), and `WINCH_GITHUB_POLL_MS=0` starts no loop. REST
closed-PR pages are read newest first with a per-repo `updated_at` cursor and
60-second overlap; `403`/`429` persist backoff from `Retry-After`/reset headers
without advancing the cursor; expiring tokens refresh before a tick and
rejected refresh credentials disable the plugin; `401` invalidates the token.
Applied outcomes close merged tasks/HITL children and cascade ready parents, or
reopen closed-unmerged tasks per the core rules. PR task links live only in
`github_pull_requests.epic_id` and `task_id`; sync preserves existing links when
it updates rows and never parses PR bodies for markers. No tag, epic release,
`Release:` marker or `release.shipped` event exists in v1.

```mermaid
flowchart LR
  A["Long-lived server listens: stdio, HTTP or webhook serve"] --> B["github.sync task starts"]
  B --> C{"WINCH_GITHUB_POLL_MS = 0?"}
  C -->|yes| Z["No poll loop"]
  C -->|no| D["Acquire github_poll_leases sync lease"]
  D -->|not leader| E["Wait for next tick"]
  D -->|leader| F["Renew lease, refresh expiring credentials"]
  F --> G{"Connected and enabled?"}
  G -->|no| H["Skip API work; report disabled with reason"]
  G -->|yes| I["For each github.com repo row"]
  I --> J{"Repo backoff active?"}
  J -->|yes| K["Skip until backoff_until"]
  J -->|no| L["GET /repos/owner/repo/pulls?state=closed<br/>paginate newest first with 60s overlap"]
  L --> M{"Response"}
  M -->|401| N["Refresh once and retry<br/>otherwise invalidate token_rejected"]
  M -->|403 or 429| O["Persist backoff from Retry-After or reset<br/>do not advance cursor"]
  M -->|other error| P["Record error and keep cursor"]
  M -->|200| Q["Upsert PR rows and apply outcome"]
  Q --> R{"PR state"}
  R -->|MERGED| S["Close task and HITL children<br/>cascade ready parents"]
  R -->|CLOSED unmerged| T["Reopen task ready or backlog"]
  R -->|OPEN| U["Record row only"]
  S --> V["Advance cursor and last_synced_at"]
  T --> V
  U --> V
  V --> W["Shutdown stops task and releases lease"]
```

## Failures and boundaries

- Manifest shape, exact pin, installed/exported version, core-version,
  registration-contract or migration-ledger failures refuse startup before
  the store opens.
- Credential failures disable only this plugin: `repo` remains registered and
  core `repo` verbs keep working; `create`/`push`/`pr_open`/`sync` refuse
  `plugin disabled: <reason>`; the read reports `disabled: true, reason`.
  Unauthenticated (no stored token) uses reason `unauthenticated`; the plugin
  is not enabled until `login` stores a valid token.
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
| `pr.js` | REST PR lookup/create/update, body validation, PR rows and artifact attach |
| `sync.js` | REST closed-PR sync, cursor/backoff and merge/close outcomes |
| `poll.js` | server task, SQLite lease and poll cycles |
| `core.js` | the sole `@igorjpimenta/winch` public-root import |
