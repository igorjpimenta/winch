# Permissions and profiles

A comprehensive target-state reference covering every implemented and proposed
permission pattern lives in [docs/permissions-example.md](../../docs/permissions-example.md)
and [docs/permissions.example.yaml](../../docs/permissions.example.yaml). The
`permissions.yaml` filename and `src/permissions` module are implemented on
this branch; the root `shared:` block (and O01/O02) is proposed and not
implemented yet.

Profiles live in one file at `~/.winch/permissions.yaml`; none ship by default.
The installed package includes `permissions.yaml.example` with recommended
profiles and examples to copy into your own file (in the Docker image it is
`/app/permissions.yaml.example`). A profile grants compiled tool entries; a token
resolves to exactly one profile, so a call is allowed only when that resolved
profile grants the tool and capability/verb and satisfies its constraints.

```yaml
profiles:
  planner:
    tools:
      backlog_get: {}
      backlog_plan:
        allow: [epic, stories]
      backlog_capability_read:
        workspace: {}
        repo:
          read: {}
          list:
            allow: [itemId, epicId, storyId]

  worker:
    tools:
      backlog_accept_*: {}
      backlog_claim: {}
      backlog_capability_prepare:
        repo:
          checkout:
            allowValues:
              force: [false]

  operator:
    extends: worker
    bypassOwnership: true
    tools:
      backlog_capability_admin:
        repo:
          '*': {}
```

- `tools` keys are exact tool names or globs (`backlog_accept_*`). Exact keys
  beat wildcards; the most-specific literal wins; unmatched patterns and
  ambiguous ties are load errors. A wildcard matching both direct and
  dispatched tools must use `{}`.
- Grants are descriptor-driven: direct tools take a top-level constraint object
  (`{}` = unrestricted); dispatched tools (currently the capability verbs) take
  `capability → verb → constraint`. An empty capability entry
  (`workspace: {}`, `repo: {}`) grants only the empty-action default read
  envelope, and an empty exact tool body (`backlog_capability_read: {}`) grants
  nothing. Verbs must be admitted by the tool's class (`read`, `bind`,
  `prepare`, or `admin`); `'*'` expands only admitted verbs and must match at
  least one. A capability wildcard that skips an entity reports a warning; an
  empty expansion is a load error.
- Constraint keys are `allow`, `deny`, `allowValues`, `denyValues`. `allow` and
  `deny` name top-level schema properties; every required arg must be in
  `allow`; unknown arg keys are load errors. `allowValues` and `denyValues` map
  an arg key to JSON values checked by deep equality when the arg is present
  (omission stays valid; schema owns requiredness and types). Deny wins over
  allow and value maps with a logged warning and an idempotent YAML comment
  appended beside the file. Denied args still reject if they match a
  `denyValues` value; conflicting entries are dropped from the allowing side.
- `extends: NAME` names one baseline in the same file. Inheritance is resolved
  before validation; maps deep-merge and child constraint fields replace
  inherited fields individually. Unknown, self, and cyclic parents are load
  errors; baselines are ordinary token-issuable profiles. `bypassOwnership` is
  inherited unless overridden and defaults to `false`; it bypasses ownership
  checks uniformly across direct and dispatched tools.
- Wildcards are expanded at load into an immutable snapshot. `tools/list`
  filters by the request's access and returns `cacheScope: "private"` with the
  original input schemas unchanged.

### Ask-gated approvals

Profiles may add a top-level `ask` map beside `tools`. It uses the same grammar
as grants and only marks actions the profile is already granted:

```yaml
profiles:
  worker:
    tools:
      backlog_done: {}
      backlog_capability_bind:
        repo:
          bind: {}
    ask:
      backlog_done: true
      backlog_capability_bind:
        repo:
          bind: true
```

- Direct tools take `true` or `false`; dispatched tools map
  `capability → verb → true|false`, and an empty entity body (`workspace: {}`)
  marks the default read envelope. Wildcards reuse the grant rules; `extends`
  merges `ask` maps with child entries winning.
- Precedence is deny > ask > allow. `authorizeToolCall` runs first, so a denied
  tool/capability/verb/argument never reaches the ask gate. Unknown tools,
  ungranted entries, invalid booleans or invalid verbs are dropped with a
  warning and an idempotent YAML comment beside the file; the rest of the
  profile still loads. An explicit `false` opts a tool out after inheritance.
- Ask gating applies to HTTP MCP calls only. The gate runs after profile
  authorization, schema parsing and identity resolution, and before capability
  class/toggle/ownership checks and handler side effects. A matching call
  creates a pending `tool_approvals` row plus a human approval task (child of
  the first existing top-level target in `taskId, itemId, id, storyId, epicId`
  order, or a root task when none exists), adds a dependency edge and parks the
  target with an exact prior-state snapshot.
- Approval identity is `tool + canonical args + origin` (`agent + harness +
  session`), excluding `winch_*`/`_meta` args and never storing or matching the
  profile. A duplicate pending call returns structured `approval_pending` with
  the existing approval id and creates no task. Overlapping asks join the same
  park; only the last resolving blocker restores the exact prior state.
- Pending waits have no timeout and rows are retained as an audit ledger. A
  disconnect leaves the approval pending; an approved-unconsumed task stays
  `in_progress` until the matching retry consumes it once and closes it `done`.
  Denial cancels the approval task, restores the target if it was the last
  blocker, and returns structured `approval_denied` with approval id, decision,
  decider and note.
- Decisions are CLI-only: `winch hitl` lists the human queue including approval
  details and `winch hitl resolve <itemId> --approve|--deny [--note text]`
  decides. The CLI commits the decision, then briefly retries
  `POST /internal/approvals/notify` on the loopback MCP runtime endpoint
  recorded in `mcp_runtime_endpoints`; a missing endpoint, connection refusal or
  no waiter is a successful no-op, while other notify errors keep the committed
  decision, log a warning and exit nonzero. The endpoint requires the runtime
  bearer token and never mutates approval state. No MCP approval tools or
  top-level `winch resolve` exist.

### Token lifecycle

HTTP MCP authenticates with per-profile bearer tokens. There is no environment
bearer and no separate profile header: every `/mcp` request sends exactly one
`Authorization: Bearer wmcp_...`, the server resolves the hashed token row in
SQLite to its single profile, and evaluates that profile's permissions snapshot
per request. Tokens live hashed in the `mcp_tokens` SQLite table (SHA-256 hex;
raw secret returned once) and are managed through the CLI:

```sh
winch profile token add --profile worker --name laptop
winch profile token list
winch profile token revoke MTK-...
```

`add` strictly loads `~/.winch/permissions.yaml` (including inheritance and
conflict warnings), requires exactly one `--profile`, rejects an unknown profile
name, and refreshes `.last-good`. `list` redacts secrets and hashes and includes
revoked rows; `revoke` takes effect on the next request without a restart.

- **No permissions file loaded:** startup warns and starts the watcher, and
  `/mcp` fails closed. Every authenticated request answers `503` with
  `reason: "permissions_unavailable"` until a valid permissions file is
  created; there is no full-access or admin-bearer fallback.
- **Permissions loaded:** every request needs exactly one valid profile bearer.
  Missing, malformed, duplicate, invalid, or revoked bearers answer `401` and
  never fall back to another profile or full access. An active token whose
  profile disappeared from the current snapshot fails closed with `403` and
  `reason: "profile_not_found"`.
- **Denied `tools/call`:** a hidden registered tool, ungranted
  tool/capability/verb, or failed arg constraint answers HTTP `403` with a
  JSON-RPC error body `code: -32003`, `message: "forbidden"`, and a distinct
  `data.reason`: `profile_not_found`, `tool_not_granted`,
  `capability_not_granted`, `verb_not_granted`, `arg_key_not_allowed`,
  `arg_key_denied`, `arg_value_not_allowed`, or `arg_value_denied`. A handler
  without a resolved access scope fails closed with `permissions_unavailable`.
  Profile authorization runs before tool-side class admission, toggle, ownership
  and schema checks, so an ungranted capability/verb is denied by profile first;
  checks that run after authorization remain ordinary rejected tool results.
- Request scope is read from the token on every request, not pinned to the MCP
  session. `tools/list` and `tools/call` both require the bearer on each
  request.

### Reload and recovery

The HTTP server watches `~/.winch/permissions.yaml` with a one-second `fs.watchFile`
poll, debounced and content-hash compared; it also catches a file created after
an absent start. Sessions read the current snapshot on each request.

- A valid change resolves inheritance, validates, applies deny-wins warnings
  (appending the YAML comment once), atomically swaps the snapshot, and refreshes
  `~/.winch/permissions.yaml.last-good` with the final accepted bytes. The watcher
  ignores its own warning write because the content hash is unchanged.
- An invalid change renames the active file to
  `permissions.yaml.<UTC-YYYYMMDDTHHMMSSZ>.rejected` (a counter suffix resolves
  same-second collisions), preserves the original body bytes, and appends a
  comment with the timestamp, error, line/column, and fix hint. If `.last-good`
  exists, it is copied back to the active path and the current snapshot keeps
  serving; without `.last-good`, a running server keeps its prior snapshot. Each
  later bad write is rejected again.
- Startup and `profile token add` refuse an invalid active file without `.last-good`.
  With `.last-good`, they reject the bad file, restore it, warn, and proceed.
  An absent active file refuses `profile token add` even when `.last-good` exists.
- A failed warning-comment append is logged and the resolved policy keeps
  serving; `.last-good` uses the original accepted bytes if the active write did
  not land.

The implementation lives in `src/permissions/` (YAML parsing, constraints, tool
compilation, extends/compile orchestration, lifecycle, watcher, and request
scope/constraint evaluation in `access.js`), `src/store/mcp-tokens.js` (hashed
token store), and `src/mcp/http.js` (authentication, per-request access, HTTP
403 denials).
