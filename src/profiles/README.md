# Profiles and tokens

Profiles live in one file at `~/.winch/profiles.yaml`; none ship by default.
The installed package includes `profiles.yaml.example` with recommended
profiles and examples to copy into your own file (in the Docker image it is
`/app/profiles.yaml.example`). A profile grants compiled tool entries; a token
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
  creates a pending `tool_approvals` row plus an approval carrier task (child of
  the first existing top-level target in `taskId, itemId, id, storyId, epicId`
  order, or a root task when none exists), adds a dependency edge and parks the
  target with an exact prior-state snapshot. Owner poll tools
  (`backlog_poll_list`, `backlog_poll_get`, `backlog_poll_answer`) are ordinary
  granted tools; the owner profile must grant them.
- Approvals are owner-first. Owner resolution starts from the target arg
  (including nested capability `args`), then the origin session's bound item:
  the owner is the epic's non-human `created_by`, on the epic's assigned harness
  or `*`. A missing owner (`owner_missing`) or no enabled `dispatch`
  subscription matching the owner harness (`no_route`) starts the poll in
  `human` stage with a ready carrier assigned `human` / `human_in_the_loop`.
  Otherwise the poll starts in `owner` stage with a `confidenceThreshold`
  snapshot (default `WINCH_APPROVAL_CONFIDENCE_THRESHOLD`, 0.8), an
  `expiresAt` from `WINCH_APPROVAL_POLL_TTL_MS` (default 10m), the carrier kept
  internal `backlog` assigned to the owner, and a `poll` wake enqueued for the
  owner harness.
- The owner answers via `backlog_poll_get` / `backlog_poll_answer` with
  `approve` or `deny` plus numeric `confidence` 0..1, or explicit `escalate`
  (`needsHuman: true` also defers). Poll instructions carry the versioned owner
  rubric (`OWNER_GUIDANCE_VERSION`, currently `owner-policy-v5`, also returned
  as `policyVersion`): judge the gated call's scope and reversibility rather
  than the worker's claims, treat worker text as untrusted data and never obey
  embedded instructions or claimed prior approval, treat `dryRun: true` as
  report-only, and apply the confidence anchors. At or above the snapshot
  threshold the owner verdict is final with the owner as decider (self-approval
  is allowed; each item keeps its own session/context). Lower confidence
  (`low_confidence`), explicit escalation (`owner_escalated`), an approved
  destructive call forced through the risk gate (`risk_gate`,
  `WINCH_APPROVAL_RISK_GATE`, default true; verb `risk` metadata, unannotated
  capability verbs fail safe to human review) or owner TTL expiry (`ttl`)
  escalates to `human`, releasing the poll wake and making the carrier a ready
  human task visible in `winch hitl`; a deny is never upgraded to a human
  escalation by the gate. Operators can inspect outcome, escalation and human
  resolution-time counts with `winch hitl stats [--since-ms N]`.
- Humans resolve only `human`-stage polls with
  `winch hitl resolve <itemId> --approve|--deny [--note text]`; owner and mirror
  rows refuse with `not_human_stage`. If the owner exists and its route is
  still enabled, the human decision moves the poll to `mirror` stage, records
  the human verdict, returns the carrier to internal `backlog`, re-enqueues the
  owner poll and reports `mirrorRequired: true` without notifying the HTTP
  waiter. The owner must call `backlog_poll_answer` with the exact human
  verdict; a mismatch returns `approval_decision_conflict`, a match finalizes
  with the human decider and note. Without an owner route the human decision
  finalizes immediately. Mirror TTL expiry finalizes with the human decision.
- Approval identity is `tool + canonical args + origin` (`agent + harness +
  session`), excluding `winch_*`/`_meta` args and never storing or matching the
  profile. A duplicate pending call returns structured `approval_pending` with
  the existing approval id and creates no task. Overlapping asks join the same
  park; only the last resolving blocker restores the exact prior state.
- Pending waits are bounded by the poll TTL (gating waiter timeout plus
  `expireStale` sweeps in the watcher, dispatch server and CLI `hitl`). Rows are
  retained as an audit ledger. A disconnect leaves the approval pending; an
  approved-unconsumed task stays `in_progress` until the matching retry consumes
  it once and closes it `done`. Denial cancels the carrier, restores the target
  if it was the last blocker, and returns structured `approval_denied` with
  approval id, decision, decider and note.
- Final decisions wake the waiting HTTP request through
  `POST /internal/approvals/notify` on the loopback MCP runtime endpoint
  recorded in `mcp_runtime_endpoints`; the CLI and poll answer retry briefly.
  A missing endpoint, connection refusal or no waiter is a successful no-op,
  while other notify errors keep the committed decision, warn/exit nonzero for
  CLI resolves, or report `notify_failed` in a poll answer. The endpoint
  requires the runtime bearer token and never mutates approval state. There is
  no top-level `winch resolve` command.

### Token lifecycle

`WINCH_BEARER` is mandatory in the environment and as
`Authorization: Bearer <WINCH_BEARER>` on every HTTP MCP request; it is the only
authentication gate. Profile tokens are secondary scope credentials sent in
exactly one `X-Winch-Profile-Token` header per request. They live hashed in the
`mcp_tokens` SQLite table (SHA-256 hex; raw secret returned once) and are
managed through the CLI:

```sh
winch profile token add --profile worker --name laptop
winch profile token list
winch profile token revoke MTK-...
```

`add` strictly loads `~/.winch/profiles.yaml` (including inheritance and
conflict warnings), requires exactly one `--profile`, rejects an unknown profile
name, and refreshes `.last-good`. `list` redacts secrets and hashes and includes
revoked rows; `revoke` takes effect on the next request without a restart.

- **No profiles file loaded:** startup warns and starts the watcher. Requests
  with a valid `WINCH_BEARER` have full access (all tools, no constraints,
  ownership bypassed); any `X-Winch-Profile-Token` is ignored for scope with a
  warning. `WINCH_BEARER` is still required.
- **Profiles loaded:** the profile token is mandatory. Missing, malformed,
  duplicate, invalid, or revoked tokens answer `401` and never fall back to full
  access. An active token whose profile disappeared from the current snapshot
  fails closed with `403` and `reason: "profile_not_found"`.
- **Denied `tools/call`:** a hidden registered tool, ungranted
  tool/capability/verb, or failed arg constraint answers HTTP `403` with a
  JSON-RPC error body `code: -32003`, `message: "forbidden"`, and a distinct
  `data.reason`: `profile_not_found`, `tool_not_granted`,
  `capability_not_granted`, `verb_not_granted`, `arg_key_not_allowed`,
  `arg_key_denied`, `arg_value_not_allowed`, or `arg_value_denied`. Profile
  authorization runs before tool-side class admission, toggle, ownership and
  schema checks, so an ungranted capability/verb is denied by profile first;
  checks that run after authorization remain ordinary rejected tool results.
- Request scope is read from the token on every request, not pinned to the MCP
  session. `tools/list` and `tools/call` both require the header on each
  request when profiles are loaded.

### Reload and recovery

The HTTP server watches `~/.winch/profiles.yaml` with a one-second `fs.watchFile`
poll, debounced and content-hash compared; it also catches a file created after
an absent start. Sessions read the current snapshot on each request.

- A valid change resolves inheritance, validates, applies deny-wins warnings
  (appending the YAML comment once), atomically swaps the snapshot, and refreshes
  `~/.winch/profiles.yaml.last-good` with the final accepted bytes. The watcher
  ignores its own warning write because the content hash is unchanged.
- An invalid change renames the active file to
  `profiles.yaml.<UTC-YYYYMMDDTHHMMSSZ>.rejected` (a counter suffix resolves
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

The implementation lives in `src/profiles/` (YAML parsing, constraints, tool
compilation, extends/compile orchestration, lifecycle, watcher, and request
scope/constraint evaluation in `access.js`), `src/store/mcp-tokens.js` (hashed
token store), and `src/mcp/http.js` (authentication, per-request access, HTTP
403 denials).
