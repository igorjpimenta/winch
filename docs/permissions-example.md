# Permissions and profiles — comprehensive example

This guide describes [`docs/permissions.example.yaml`](permissions.example.yaml),
a target-state reference covering every permission pattern in the Winch
permissions inventory (`P01`–`P24` and open choices `O01`–`O02`).

> **Status: target state, not all executable on this commit.** The
> `~/.winch/permissions.yaml` filename (renamed cleanly from
> `~/.winch/profiles.yaml`, with `.last-good` and `.rejected` siblings),
> `permissions.yaml.example`, and the `src/permissions` module are implemented
> on this branch. The root `shared:` block is decided design for the
> permissions/profiles feature but is **not implemented** yet. The `profiles:`
> grammar and the runtime gates below are implemented today. The two open
> choices are shown as commented alternatives, not live YAML. The shipped
> `permissions.yaml.example` is the compiled starter; this target example is
> documentation and is deliberately not compiled by the test suite.

## Quick start and reading order

1. Open [`docs/permissions.example.yaml`](permissions.example.yaml) beside this
   guide.
2. Read the file top-down: root `shared:` defaults first, then profiles from
   `planner` through `capability_wildcard`, then the open choices at the bottom.
3. Use the profile walkthrough and coverage matrix below to find the YAML shape
   and expected runtime/load behavior for each pattern id.

Target path and sidecars:

```text
~/.winch/permissions.yaml
~/.winch/permissions.yaml.last-good
~/.winch/permissions.yaml.<UTC-timestamp>.rejected
```

There is no legacy `profiles.yaml` fallback. Mint tokens per profile with
`winch profile token add --profile NAME [--name LABEL]`; the secret prints once.
HTTP callers authenticate with the profile token itself as
`Authorization: Bearer wmcp_...` plus `X-Winch-Harness: <harness>`. There is no
global/admin bearer and no separate profile header: the server resolves the
token row to exactly one profile on every request.

## Layering and merge model

| Level | Key | Applies to | Rule |
| --- | --- | --- | --- |
| L0 root defaults (proposed) | `shared:` | stdio and HTTP | Base `tools` + `ask` for every loaded profile; not a profile; not token-issuable. |
| L1 profile | `profiles.<name>` | HTTP token scope | Allowed keys: `extends`, `bypassOwnership`, `tools`, `ask`. One token resolves to one profile. |
| L2 tool grant | `tools.<tool-or-glob>` | per profile | Exact name or glob; direct tools take a constraint map, dispatched capability tools take capability → verb → constraint. |
| L3 capability/verb | `backlog_capability_*` body | dispatched tools | Verb must be admitted by the tool class (`read`, `bind`, `prepare`, `admin`); `'*'` expands admitted verbs. |
| L4 argument constraint | `allow`, `deny`, `allowValues`, `denyValues` | direct or verb args | Validates top-level schema properties; deny wins conflicts with warning + YAML comment. |
| L5 ask | `ask:` | HTTP MCP only today | Boolean layer marking already-granted direct tools or entity/verb pairs for approval; `false` opts out. |

Proposed merge order for shared: validate the root shape, merge `shared` as the
base under each profile, resolve `extends:` chains, deep-merge raw `tools` and
`ask` maps with the profile winning, compile tool grants against the surface,
then compile `ask` against the final compiled grants. Constraint fields replace
individually; maps deep-merge. `shared:` applies to every loaded profile,
including profiles used as `extends:` baselines.

Dependency direction: shared permissions stand alone for stdio and HTTP;
profiles layer on top. The target root therefore needs to accept a
`shared:`-only file with no `profiles:` map for standalone stdio/HTTP baseline
use; current validation still requires a non-empty `profiles` map, so that is
part of the pending shared implementation. Likewise, current ask gating is
HTTP-only: how shared `ask` should behave on stdio is not part of the decided
shared contract and must be settled when shared enforcement is wired into stdio.

## Profile walkthrough

| Profile | Pattern ids | What to look for |
| --- | --- | --- |
| `shared:` root (proposed) | P02, P19, P21 | Minimal shared baseline grants direct reads and list/describe; shared `ask` marks `backlog_get: true` so profiles inherit it and can opt out. `bypassOwnership` is intentionally absent (O01). |
| `planner` | P03, P08, P10, P12, P15, P18 | Exact direct grants with `allow`; exact `backlog_capability_read` with `workspace: {}` default read envelope and `repo` verbs; `denyValues` on `backlog_drop.id`. |
| `worker` | P08, P09, P10, P15, P16, P17, P19, P20, P21 | Tool glob `backlog_accept_*`; direct `deny` on `backlog_delegate.executionArgs`; dispatched bind deny `force`; checkout `allowValues.force: [false]`; direct/dispatched/wildcard/empty-entity ask entries. |
| `reviewer` | P06, P07, P19, P20, P21 | `extends: worker`; child `allow` replaces inherited list allow; explicit `false` opts out of shared direct ask, inherited direct ask, inherited dispatched bind ask, and inherited repo wildcard ask while keeping `workspace: {}` ask. |
| `operator` | P06, P07, P13 | `extends: worker`; `bypassOwnership: true`; admin verb wildcard `repo: { "*": {} }` expands admitted admin verbs (`prune`, `remote_add`). |
| `operator_scoped` | P06, P07 | `extends: operator` with `bypassOwnership: false` overrides inherited true; narrows inherited admin wildcard with `prune.deny: [force]`. Inherited tools remain because grant removal is undecided (O02). |
| `glob_example` | P08, P09 | `backlog_capability_*: {}` matches both direct and dispatched tools, so it must use `{}`; exact `backlog_capability_admin` and exact `backlog_get` beat their wildcard/shared entries; `backlog_accept_*` shows a narrower glob. |
| `empty_dispatched` | P11 | Exact dispatched body `backlog_capability_admin: {}` compiles to no grant; that tool stays hidden from `tools/list` while inherited shared tools remain. |
| `capability_wildcard` | P14 | Capability wildcard `"*": { read: {} }` grants `repo` read; `workspace` has no read verb, so it is skipped with a warning and an idempotent YAML comment; the flow still loads. |

## Pattern coverage matrix

| ID | Pattern | Where covered | Behavior |
| --- | --- | --- | --- |
| P01 | Root shape | `profiles:` root; header notes | Current root allows only `profiles`; target adds `shared`. Root must be a map; unknown root keys reject; current `profiles` map must be non-empty. |
| P02 | Shared block (proposed) | `shared:` at top | Optional base `tools` + `ask`, defaults with profile override, all loaded profiles, not token-issuable; validation split matches profiles. Not implemented on current head. |
| P03 | Profile keys | Every profile | Allowed keys `extends`, `bypassOwnership`, `tools`, `ask`; any other key rejects. A profile without `extends` must declare `tools`; `tools: {}` is valid. |
| P04 | No-policy fallback | Header notes; not YAML | Fail closed: with no permissions file loaded, `/mcp` answers 503 `permissions_unavailable`; there is no admin/global bearer and no full-access fallback. |
| P05 | Token scope | Header notes; not YAML | Per-profile bearer `Authorization: Bearer wmcp_...` is the only credential; one token maps to exactly one profile resolved server-side from its row; missing/malformed/duplicate/invalid/revoked → 401; removed profile → 403 `profile_not_found`. |
| P06 | Inheritance | `reviewer`, `operator`, `operator_scoped` | `extends` deep-merges `tools` and `ask`; child constraint fields replace inherited fields individually; child boolean wins; unknown/self/cyclic parent rejects. |
| P07 | Ownership bypass | `operator` true, `operator_scoped` false, `reviewer` explicit false | Profile-level boolean only; default false; inherited unless overridden; uniform for direct (`not_assignee`) and dispatched (`not_owned`) tools. O01 covers whether shared may set it. |
| P08 | Exact direct tool | `shared.backlog_get: {}`, `planner`/`worker` direct maps, `glob_example.backlog_get` | Constraint map; `{}` unrestricted; exact key beats wildcards; required args must be in `allow` when `allow` is set. |
| P09 | Tool glob | `worker.backlog_accept_*`, `glob_example` | Expands matching names at load; unmatched or ambiguous tie rejects; wildcard matching both direct and dispatched must use `{}`; exact beats wildcard, otherwise highest literal specificity wins. |
| P10 | Exact dispatched tool | `planner`/`worker`/`operator` capability tools | `capability → verb → constraint`; verbs must be admitted by tool class; tool hidden if nothing compiles. |
| P11 | Empty exact dispatched | `empty_dispatched.backlog_capability_admin: {}` | Grants nothing, no load error; the tool is absent from compiled grants and `tools/list`. |
| P12 | Empty capability entry | `workspace: {}` under read in `planner` and `worker` | Grants only the default read envelope for that capability; an empty non-read capability entry rejects (e.g. `backlog_capability_bind: { repo: {} }`). |
| P13 | Verb wildcard | `operator.backlog_capability_admin.repo."*"` | Expands every admitted verb for the tool class on the entity; empty expansion rejects. |
| P14 | Capability wildcard | `capability_wildcard.backlog_capability_read."*"` | Expands entities with the action body; invalid entities are skipped with a warning and YAML comment; zero valid expansion rejects. |
| P15 | `allow` | `planner`, `worker`, `glob_example` | Present args outside whitelist reject `arg_key_not_allowed`; every required schema arg must be listed; unknown key or missing required arg rejects at load; `allow: []` accepts no args. |
| P16 | `deny` | `worker.backlog_delegate`, `worker.backlog_capability_bind`, `operator_scoped` prune | Present denied key rejects `arg_key_denied`; wins over allow/value maps with warning + YAML comment; doc comment shows allow/deny conflict. |
| P17 | `allowValues` | `worker` checkout `force: [false]` | Present arg must deep-equal a listed JSON value; absent optional arg stays valid; conflicts with deny/denyValues drop the allowing entry with warning. |
| P18 | `denyValues` | `planner.backlog_drop.id`, `worker.backlog_update.taskId` | Present arg matching listed JSON value rejects `arg_value_denied`; absent optional arg stays valid; conflicts with `deny` drop with warning. |
| P19 | Direct ask / opt-out | `shared.ask.backlog_get: true`, `worker.ask.backlog_done: true`, `reviewer.ask` false | True asks HTTP direct tool call; explicit false overrides shared/inherited true; only granted tools allowed; invalid ask warns-drops. |
| P20 | Dispatched ask / opt-out | `worker.ask.backlog_capability_bind`, `reviewer` false | Boolean per granted entity/verb; false disables ask; unknown/ungranted/class-invalid entries warn-drop. |
| P21 | Ask wildcard / empty entity | `worker.ask.backlog_accept_*`, `workspace: {}`, `repo: { "*": true }`; `reviewer` `"*": false` | Same pattern/expansion rules as grants, but unmatched/ambiguous entries warn-drop instead of rejecting; empty entity asks default read envelope when granted; action wildcard applies over granted verbs. |
| P22 | Approval behavior | Runtime; not YAML | Matching HTTP call creates pending approval row + human task + park/fence; duplicate pending returns `approval_pending`; overlapping asks join the park; CLI-only `winch hitl resolve`; no timeout/polling; identity excludes profile and transport keys. |
| P23 | Precedence and denials | Runtime; header + guide | `deny > ask > allow`; authorization runs before schema/identity/ask. Eight profile denial reasons: `profile_not_found`, `tool_not_granted`, `capability_not_granted`, `verb_not_granted`, `arg_key_not_allowed`, `arg_key_denied`, `arg_value_not_allowed`, `arg_value_denied` (HTTP 403 JSON-RPC `-32003`, message `forbidden`, reason in `data.reason`). A handler without a resolved access scope fails closed with `permissions_unavailable`; an absent permissions file fails closed before dispatch with HTTP 503 `permissions_unavailable`. |
| P24 | Ownership runtime | `operator` / `operator_scoped` / `reviewer` | Direct tools return `not_assignee`; capability dispatch returns `not_owned`; skipped only by profile `bypassOwnership: true`. |
| O01 | `bypassOwnership` in shared | Comment block at bottom | Undecided: not shareable / shared false only / shared boolean with profile override. Shared true would bypass ownership for every loaded profile unless each overrides false. |
| O02 | Opting out of shared grant | Comment block at bottom | Undecided: `tools: { name: false }` removal (hide + `tool_not_granted`) / deny required args only / no removal. `deny` only constrains arguments and cannot hide no-arg tools. |

## Load outcomes: reject vs warn-drop vs runtime

The example intentionally contains only valid live shapes, except the P14
capability wildcard whose `workspace` skip is the documented warning path.
These are the other outcomes to expect when editing:

- **Reject file (structural `tools` error):** unknown root/profile key, missing
  `profiles` map, profile without `extends` missing `tools`, unmatched tool
  glob, ambiguous wildcard tie, wildcard matching both direct and dispatched
  without `{}`, unknown capability/entity/verb, class mismatch, verb wildcard
  admitting nothing, empty non-default capability entry, invalid constraint,
  unknown arg key, required arg missing from `allow`, unknown/self/cyclic
  `extends`, or duplicate YAML key.
- **Warn and drop entry (rest loads; YAML comment appended):** unknown or
  ungranted ask entries, wrong ask value type, ambiguous ask wildcard, empty ask
  selection where no default envelope applies, capability wildcard skipping an
  entity that does not support the body, and deny-wins conflicts in constraints
  (the allowing side is dropped).
- **Runtime rejection:** profile authorization fails with one of the eight HTTP
  403 reasons above; ask gate returns `approval_pending`, `approval_denied`, or
  a target-park rejection; ownership returns `not_assignee`/`not_owned`;
  capability handler rejects class/toggle/declaration/business errors.

Invalid examples are kept out of the live YAML because they would either reject
the file or append warning comments on every load. Use the shapes described
above when testing the failure paths.

## Ask approvals in one pass

`ask` is a separate map beside `tools`, not an argument constraint. It can only
mark tools/actions the profile is already granted; it never widens a grant.
Precedence is `deny > ask > allow`: `authorizeToolCall` rejects a denied
tool/capability/verb/argument before the ask gate runs. On HTTP MCP, after
profile authorization, schema parsing, and identity resolution, a matching ask
creates a pending `tool_approvals` row and a human approval task, parks the
first existing target in `taskId → itemId → id → storyId → epicId` order (or a
root task), and blocks without timeout or polling. Operators decide through
`winch hitl` / `winch hitl resolve <itemId> --approve|--deny [--note text]`.
Approved-unconsumed tasks stay `in_progress` until the matching retry consumes
them once; denial restores the target and returns `approval_denied`.
