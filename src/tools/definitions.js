// definitions.js — the MCP tool surface: names, descriptions, JSON schemas.
// Behaviour lives one file per family; this file is the contract a harness reads.

export const CAPABILITY_TOOL_META = Object.freeze({
  backlog_capability_read: Object.freeze({ class: "read", capabilityArg: "name" }),
  backlog_capability_bind: Object.freeze({ class: "bind", capabilityArg: "capability" }),
  backlog_capability_prepare: Object.freeze({ class: "prepare", capabilityArg: "capability" }),
  backlog_capability_admin: Object.freeze({ class: "admin", capabilityArg: "capability" }),
});

export const TOOL_DEFS = [
    {
      name: "backlog_claim",
      description:
        "Atomically claim work for THIS agent (identity resolved from request meta / environment). With `taskId`, claims that one task: " +
        "it must be ready AND currently claimable (deps done, caps intersect) — otherwise refused as not_claimed / not_ready, never queued. " +
        "Without `taskId`, claims the highest-priority ready task for this agent and silently tries the next candidate on a race. " +
        "Same CAS semantics under a per-identity lease either way; a targeted race gives back `raced`, never a partial claim.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          taskId: { type: "string", description: "Task item id (opaque). Omit to claim the highest-priority ready task." },
          capabilities: {
            type: "array",
            items: { type: "string" },
            description: "Capability tags this agent offers; filters tasks whose required caps intersect.",
          },
          dryRun: {
            type: "boolean",
            description: "Report the task (or the next candidate) without claiming it.",
          },
        },
      },
    },
    {
      name: "backlog_assign",
      description:
        "Set (or clear) the assignee of a task or a story; that row is what wakes the assignee. " +
        "Assigning moves a backlog item to ready; clearing it returns the item to backlog. " +
        "A task assignee claims and delivers it. A story assignee breaks it down first: it reads the story and appends the tasks with " +
        "`backlog_append`, unassigned, so the planner can route them — use story assignment when the breakdown is not known at plan time. " +
        "Refuses to reassign a task already in progress by someone else. " +
        "Refuses to make a task ready while a capability it declares is not set up (off, missing its own requirement, or unbound); " +
        "the error names the declaration and the verb that satisfies it. " +
        "Passing `agent: null` or \"\" clears it. " +
        "The reserved agent `human` assigns human work with the reserved harness `human_in_the_loop`. " +
        "Optional `tags` replaces the item's tags. " +
        "A successful result may carry `warning.code: \"no_route\"` when no enabled dispatch subscription matches the harness — the row is ready but will not wake until a receiver is registered.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          id: { type: "string", description: "Item id (opaque) for a task or a story." },
          agent: { type: ["string", "null"], description: "Target agent id, or null/\"\" to unassign." },
          tags: {
            type: "array",
            items: { type: "string" },
            description: "Tags the item requires; replaces existing tags.",
          },
        },
      },
    },
    {
      name: "backlog_delegate",
      description:
        "Hand part of a task to another worker without changing the parent's accountable assignee. Creates a child task under the parent, " +
        "assigns it to `agent`, adds it to the parent's dependency wait, and parks the parent in `blocked`. Additional children may be " +
        "delegated while the parent is dependency-blocked; it returns to `ready` when every child closes. Use `agent: \"human\"` for " +
        "human work; the child carries the reserved human pair.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["taskId", "agent", "title"],
        properties: {
          taskId: { type: "string", description: "Parent task item id (opaque). The caller must be its accountable assignee or it must be unassigned." },
          agent: { type: "string", description: "Worker agent that claims and delivers the child. Use `human` for human work." },
          title: { type: "string", description: "Child task title." },
          childKey: { type: "string", description: "Stable fan-out lane name, e.g. docs. Same parent + key + visitSeq returns the existing child." },
          visitSeq: { type: "integer", minimum: 0, description: "Fan-out round for this childKey; default 0. A review re-run uses 1." },
          description: { type: "string", description: "Child task description." },
          acceptance: { type: "string", description: "What done means for the child. Defaults to the parent acceptance." },
          tags: {
            type: "array",
            items: { type: "string" },
            description: "Tags the child requires. Defaults to the parent tags.",
          },
          executionKind: {
            type: "string",
            enum: ["gate", "manual"],
            description: "How the child is executed; default manual.",
          },
          executionArgs: { type: "object", description: "Execution arguments for the child." },
          reason: { type: "string", description: "Why the work is delegated; recorded on the parent wait." },
        },
      },
    },
    {
      name: "backlog_plan",
      description:
        "Create a whole plan in one call: an epic, its stories, and their tasks, wired with dependencies. This is how a planner " +
        "protocols a demand — the spec goes INTO the records (task description, story acceptance, tags), because a " +
        "worker receives only a task id and reads the record itself. Tasks land `backlog`; assigning one moves it to `ready`. Use " +
        "`backlog_assign`. `dependsOn` references other tasks in the same plan by key (default `s<story>t<task>`, zero-based) " +
        "and may only point backward, so the plan is acyclic by construction. All-or-nothing: an invalid key rolls back the plan. " +
        "A story or task may declare `capabilities` — what the work needs from the deployment, such as a git worktree when the " +
        "`repo` capability is on. Names are deployment-specific; list them with `backlog_capability_list`. A declaration is a " +
        "requirement, not an allocation: nothing is cloned at plan time, and assigning a task whose declared capability is not " +
        "set up is refused. " +
        "A successful result may carry `warning.code: \"no_route\"` when no dispatch subscription is registered at all — nothing can wake until a receiver is.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["epic", "stories"],
        properties: {
          epic: {
            type: "object",
            description: "The epic this plan creates.",
            additionalProperties: false,
            required: ["title"],
            properties: {
              title: { type: "string" },
              description: { type: "string", description: "Why this epic exists and any shared constraint." },
              acceptance: { type: "string", description: "What done means for the epic." },
              priority: { type: "integer", description: "0-100, default 50." },
            },
          },
          stories: {
            type: "array",
            minItems: 1,
            description: "Stories to create under the epic, each with its tasks.",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["title", "tasks"],
              properties: {
                title: { type: "string" },
                description: { type: "string" },
                acceptance: { type: "string", description: "Verifiable acceptance criteria; every worker on this story sees it." },
                priority: { type: "integer" },
                tags: { type: "array", items: { type: "string" }, description: "Default tags for the story's tasks." },
                capabilities: {
                  type: "array",
                  items: { type: "string" },
                  description: "Capabilities every task in this story needs; a task may override. Names are deployment-specific — list them with `backlog_capability_list`. The declaration is enforced at assignment: winch refuses to make a task ready until its declared capabilities are set up.",
                },
                tasks: {
                  type: "array",
                  minItems: 1,
                  items: {
                    type: "object",
                    additionalProperties: false,
                    required: ["title"],
                    properties: {
                      title: { type: "string" },
                      description: { type: "string", description: "Everything the worker needs: what to build, where, and the constraints. There is no other brief." },
                      key: { type: "string", description: "Referenced by dependsOn; defaults to s<story>t<task> (zero-based)." },
                      executionKind: { type: "string", enum: ["gate", "manual"] },
                      executionArgs: { type: "object", description: "Structured args the worker's harness understands." },
                      tags: { type: "array", items: { type: "string" }, description: "Tags the work truly needs." },
                      capabilities: {
                        type: "array",
                        items: { type: "string" },
                        description: "Capabilities this task needs; inherits the story's list when omitted. Example: `repo` when the work edits a git repository — the worker then starts inside a worktree instead of an empty workspace.",
                      },
                      dependsOn: { type: "array", items: { type: "string" }, description: "Keys of earlier tasks in this plan that must finish first." },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
    {
      name: "backlog_append",
      description:
        "Append to an existing plan: add stories to an epic, and/or tasks to a story, after work has started. Use it for a gap a worker " +
        "found, a follow-up from review, or a story split discovered late. Both kinds are written with the same self-sufficient record a " +
        "planned item carries; tasks land `backlog` unless `assigned` is given (then `ready`), and a `task.appended` row is written so a dispatcher can " +
        "route them. `dependsOn` accepts a key from this call or an existing item id. A task or story may declare `capabilities`; a task appended " +
        "without one inherits its story's declarations. All-or-nothing.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          epicId: { type: "string", description: "Epic item id (opaque)." },
          storyId: { type: "string", description: "Story item id (opaque)." },
          stories: {
            type: "array",
            description: "Stories to append to epicId.",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["title", "tasks"],
              properties: {
                title: { type: "string" },
                description: { type: "string" },
                acceptance: { type: "string", description: "Verifiable criteria; every worker on the story reads them." },
                priority: { type: "integer" },
                tags: { type: "array", items: { type: "string" } },
                capabilities: {
                  type: "array",
                  items: { type: "string" },
                  description: "Capabilities this story's tasks need; a task may override. List valid names with `backlog_capability_list`.",
                },
                tasks: {
                  type: "array",
                  minItems: 1,
                  items: {
                    type: "object",
                    additionalProperties: false,
                    required: ["title"],
                    properties: {
                      title: { type: "string" },
                      description: { type: "string" },
                      key: { type: "string", description: "Referenced by dependsOn within this call; defaults to s<story>t<task>." },
                      executionKind: { type: "string", enum: ["gate", "manual"] },
                      executionArgs: { type: "object" },
                      tags: { type: "array", items: { type: "string" } },
                      capabilities: { type: "array", items: { type: "string" }, description: "Inherits the story's list when omitted." },
                      assigned: { type: "string", description: "Leave empty so the planner routes it." },
                      dependsOn: { type: "array", items: { type: "string" } },
                    },
                  },
                },
              },
            },
          },
          tasks: {
            type: "array",
            description: "Tasks to append to storyId.",
            minItems: 1,
            items: {
              type: "object",
              additionalProperties: false,
              required: ["title"],
              properties: {
                title: { type: "string" },
                description: { type: "string", description: "What to build, where, how to verify, what is out of scope." },
                key: { type: "string", description: "Referenced by dependsOn within this call; defaults to a<index>." },
                executionKind: { type: "string", enum: ["gate", "manual"] },
                executionArgs: { type: "object" },
                tags: { type: "array", items: { type: "string" } },
                capabilities: { type: "array", items: { type: "string" }, description: "Capabilities this task needs; inherits the story's declarations when omitted." },
                assigned: { type: "string", description: "Leave empty so the planner routes it." },
                dependsOn: { type: "array", items: { type: "string" } },
              },
            },
          },
        },
      },
    },
    {
      name: "backlog_drop",
      description:
        "Disable an epic, story or task that was never claimed — a plan correction, a duplicate, or a story that no longer applies. " +
        "Nothing is deleted: the item and everything under it move to `cancelled`, dependencies are left in place (a cancelled dependency " +
        "counts as resolved), and each task leaves a `task.dropped` row. Refused if anything under it has been claimed (claimed_at set, " +
        "or any status other than backlog/ready): closing real work is `backlog_done`'s job. `backlog_restore` undoes this.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["id"],
        properties: {
          id: { type: "string", description: "Item id (opaque): epic, story or task." },
          reason: { type: "string", description: "Why it is being dropped; recorded on each audit row." },
        },
      },
    },
    {
      name: "backlog_restore",
      description:
        "Undo `backlog_drop`: return a dropped epic, story or task, and everything dropped with it, to the queue (epic ready, " +
        "story ready, task ready), writing a `task.restored` row for each. Dependencies were never removed, so ordering comes back intact.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["id"],
        properties: { id: { type: "string", description: "Item id (opaque): epic, story or task." } },
      },
    },
    {
      name: "backlog_get",
      description:
        "Read the backlog at any level with one call: pass an epic item id for the whole tree (stories, acceptance, every task, results, " +
        "artifacts, counts), a story item id for the story with its tasks and parent epic, or a task item id for the task with its story " +
        "acceptance, epic, artifacts, dependencies and readiness. Read-only; never claims.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["id"],
        properties: {
          id: { type: "string", description: "Item id (opaque): epic, story or task." },
          capabilities: {
            type: "array",
            items: { type: "string" },
            description: "For a task read: capabilities this agent offers, matched against the item's tags for readiness.",
          },
        },
      },
    },
    {
      name: "backlog_accept_wake",
      description:
        "Acquire the execution lease for a story/append/review wake. Call this once before doing planner work. " +
        "The dispatcher marks one consumer active; this CAS makes it the only session allowed to act.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["admissionId", "attemptNo", "leaseEpoch"],
        properties: {
          admissionId: { type: "string", description: "Admission id from the wake payload." },
          attemptNo: { type: "integer", description: "Attempt number from the wake payload." },
          leaseEpoch: { type: "integer", description: "Lease epoch from the wake payload; stale epochs are rejected." },
        },
      },
    },
    {
      name: "backlog_update",
      description:
        "Report liveness and progress on a task you have claimed. `heartbeat: true` refreshes last_heartbeat " +
        "(the sweeper reclaims tasks whose lease expires without heartbeats). `progressSummary`/`comment` append " +
        "an audit event. Only the assigned agent may update.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["taskId"],
        properties: {
          taskId: { type: "string", description: "Task item id (opaque)." },
          attemptId: { type: "string", description: "Attempt id from recovery or claim; fences a stale session out of a newer attempt." },
          leaseEpoch: { type: "integer", description: "Execution lease epoch from claim or recovery; required for wake-owned attempts." },
          heartbeat: { type: "boolean", description: "Refresh liveness (default true)." },
          progressSummary: { type: "string", description: "One-line progress note for the audit trail." },
          comment: { type: "string", description: "Freeform note appended as an audit event." },
          addArtifact: {
            description: "Artifact path/URL produced so far; recorded as an audit event and carried into downstream handoffs. String URI or {uri, kind?, label?}. Kinds in config hitlArtifactKinds (default pr/release/design) spawn the human review child.",
            anyOf: [
              { type: "string" },
              {
                type: "object",
                properties: {
                  uri: { type: "string" },
                  kind: { type: "string" },
                  label: { type: "string" },
                },
                required: ["uri"],
              },
            ],
          },
          addArtifactKind: { type: "string", description: "Override artifact kind (e.g. pr). Defaults to inference from the URI." },
        },
      },
    },
    {
      name: "backlog_done",
      description:
        "Close a task you have claimed: status → done, result summary recorded, audit event appended. " +
        "Only the assigned agent may complete it. The next dependent task becomes claimable.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["taskId", "resultSummary"],
        properties: {
          taskId: { type: "string", description: "Task item id (opaque)." },
          attemptId: { type: "string", description: "Attempt id from recovery or claim; fences a stale session out of a newer attempt." },
          leaseEpoch: { type: "integer", description: "Execution lease epoch from claim or recovery; required for wake-owned attempts." },
          resultSummary: { type: "string", description: "One-paragraph outcome (success or failure)." },
          artifacts: { type: "array", items: { type: "string" }, description: "Paths/URLs of produced artifacts (diff, doc, PR)." },
        },
      },
    },
    {
      name: "backlog_block",
      description:
        "Mark a task you have claimed as blocked with a reason; optionally declare what it is blocked by " +
        "(`blockedBy: {kind, id}`) which adds a dependency edge (cycle-checked). Blocked tasks leave the " +
        "ready queue until an operator unblocks them. Only the assigned agent may block.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["taskId", "reason"],
        properties: {
          taskId: { type: "string", description: "Task item id (opaque)." },
          attemptId: { type: "string", description: "Attempt id from recovery or claim; fences a stale session out of a newer attempt." },
          leaseEpoch: { type: "integer", description: "Execution lease epoch from claim or recovery; required for wake-owned attempts." },
          reason: { type: "string", description: "Why the task cannot proceed." },
          gateType: { type: "string", description: "Human gate being opened (roadmap|architecture|release|custom) — stamps gate_type; resume clears it." },
          blockedBy: {
            type: "object",
            additionalProperties: false,
            required: ["kind", "id"],
            properties: {
              kind: { type: "string", enum: ["epic", "story", "task"] },
              id: { type: "string" },
            },
            description: "Item this task now depends on (edge added, cycle-checked).",
          },
        },
      },
    },
    {
      name: "backlog_capability_list",
      description:
        "List the capabilities this deployment implements and whether each is on. Each row also says what the capability adds " +
        "(`summary`), which item kinds accept it (`appliesTo`), and how a declaration is satisfied (`satisfiedBy`) — this is the " +
        "list to declare from when planning. Settings stay operator state and are not exposed here. A capability that is off is " +
        "still listed, so a caller can tell 'turned off' from 'does not exist'.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {},
      },
    },
    {
      name: "backlog_capability_read",
      description:
        "Read one capability for one item: whether the item declares it (`declared`), whether it applies and is enabled on this " +
        "deployment, whether a live row satisfies it (`satisfied`), why not (`unmet`: off, requires, unbound, unknown), plus " +
        "the capability's own data block (workspace: state, path, since and whether the directory currently exists; repo: " +
        "remote, branch, path, state and whether the worktree currently exists). Declaring a capability and satisfying it are " +
        "different facts: a declared repo with no checkout reads `declared: true, satisfied: false, unmet: \"unbound\"`. " +
        "Optional `verb` selects a declared read-class verb instead: `read` (this row), `list` (every row with disk truth; " +
        "args may narrow by storyId/epicId/itemId), or `check` (network probe: does the base exist on the remote). " +
        "Unknown capability name, verb or item id answers not_found/rejected. The wake payload names capabilities only, so " +
        "this is how a receiver learns their data. Read-only: it never creates a directory, a row, or a worktree.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["name"],
        properties: {
          name: { type: "string", description: "Capability name, e.g. workspace or repo." },
          itemId: { type: "string", description: "Item id (opaque). Required unless a verb such as list is selected." },
          verb: { type: "string", description: "Optional read-class verb to invoke instead of the default envelope." },
          args: { type: "object", description: "Verb-specific arguments, as described by backlog_capability_describe." },
        },
      },
    },
    {
      name: "backlog_capability_describe",
      description:
        "Describe one capability's verb contract from the same meta.verbs table that dispatches calls. Without `verb`, " +
        "returns the capability's declared verbs with class, network flag and summary. With `verb`, returns that verb's " +
        "JSON Schema for `args`, its class and whether it spends network. Use it before calling a capability action when " +
        "backlog_capability_list or the item's unmet sentence is not enough.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["capability"],
        properties: {
          capability: { type: "string", description: "Capability name, e.g. repo or workspace." },
          verb: { type: "string", description: "Optional verb to fetch the argument schema for." },
        },
      },
    },
    {
      name: "backlog_capability_bind",
      description:
        "Bind an item to a capability's resource. The verb and its arguments come from backlog_capability_describe: this " +
        "tool admits class \"bind\" only. For repo that is `bind`, and its remote must already be a key an operator " +
        "registered — raw URLs are refused; register them with remote_add first. Example: { capability: \"repo\", " +
        "verb: \"bind\", itemId: \"TASK-…\", args: { remote: \"github.com/acme/site\" } }. The item must be assigned to you.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["capability", "verb"],
        properties: {
          capability: { type: "string", description: "Capability name, e.g. repo." },
          verb: { type: "string", description: "A verb whose declared class is bind." },
          itemId: { type: "string", description: "Item id (opaque); must be assigned to the caller." },
          args: { type: "object", description: "Verb arguments; see backlog_capability_describe { capability, verb }." },
        },
      },
    },
    {
      name: "backlog_capability_prepare",
      description:
        "Create or refresh what an item's capability needs on disk. This tool admits class \"prepare\": core verbs " +
        "are workspace → provision and repo → checkout, and plugins add more — call backlog_capability_describe " +
        "{ capability } for the active verb list and argument schemas before calling (for example the GitHub plugin " +
        "adds repo create, push, pr_open and sync). `checkout` can take up to 180 s, and args.force discards an " +
        "uncommitted tree. The item must be assigned to you and the capability must be enabled. For the repo a " +
        "network check is a read-class verb: use backlog_capability_read with verb \"check\".",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["capability", "verb"],
        properties: {
          capability: { type: "string", description: "Capability name, e.g. repo or workspace." },
          verb: { type: "string", description: "A verb whose declared class is prepare." },
          itemId: { type: "string", description: "Item id (opaque); must be assigned to the caller." },
          args: { type: "object", description: "Verb arguments; see backlog_capability_describe { capability, verb }." },
        },
      },
    },
    {
      name: "backlog_capability_admin",
      description:
        "Deployment-wide capability operations that are not scoped to an item. This tool admits class \"admin\": repo → " +
        "prune, remote_add. Arguments come from backlog_capability_describe. Hold this tool only on an operator profile " +
        "or a per-agent token that is allowed to delete clones.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["capability", "verb"],
        properties: {
          capability: { type: "string", description: "Capability name, e.g. repo." },
          verb: { type: "string", description: "A verb whose declared class is admin." },
          args: { type: "object", description: "Verb arguments; see backlog_capability_describe { capability, verb }." },
        },
      },
    },
    {
      name: "backlog_resume",
      description:
        "Operator resolution of a human gate: blocked → ready with claim fields and gate metadata cleared, " +
        "so the task re-enters the queue for a fresh claim. One resume per gate — a second call is rejected " +
        "as not_resumable.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["taskId"],
        properties: {
          taskId: { type: "string", description: "Task item id (opaque)." },
          actor: { type: "string", description: "Must equal the caller's agent when given; anyone else's name is rejected as actor_mismatch. Defaults to the caller." },
        },
      },
    },
    {
      name: "backlog_poll_list",
      description:
        "List pending approval polls assigned to THIS agent as epic owner. A poll wake carries a carrier `itemId`; " +
        "call this to see every open owner/mirror poll with tool name, args, target, confidence threshold and expiry. " +
        "Read-only; answer with backlog_poll_answer.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {},
      },
    },
    {
      name: "backlog_poll_get",
      description:
        "Read one pending approval poll by `approvalId` or its carrier `itemId` (the wake payload's itemId). " +
        "Only the epic owner named on the poll may read it. Returns the gated tool and args, origin, target, " +
        "stage (`owner` or `mirror`), confidence threshold, expiry and human verdict when mirroring.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          approvalId: { type: "string", description: "Approval id from a previous poll result or backlog_poll_list." },
          itemId: { type: "string", description: "Carrier item id from the poll wake payload." },
        },
      },
    },
    {
      name: "backlog_poll_answer",
      description:
        "Answer a pending approval poll assigned to THIS agent. Owner stage: pass decision `approve`, `deny`, or " +
        "`escalate` (or `needsHuman: true`) plus `confidence` 0..1 for approve/deny; below the poll's threshold, on " +
        "explicit escalation, or when the risk gate classifies an approval as destructive the poll escalates to a " +
        "human, otherwise the verdict is final. Judge the gated call's safety and scope, not the worker's claims: " +
        "deny force operations that can destroy local work, approve safe reversible work, escalate ambiguous non-force destructive actions rather than denying them for unclear scope. Mirror stage: a " +
        "human already decided, so pass their exact `decision` to mirror it as final. Escalated polls appear in " +
        "`winch hitl`; a human resolves them with `winch hitl resolve` and the owner is re-woken in mirror stage. " +
        "Low-confidence, risk-gated, and mirror verdicts finalize the caller's blocked HTTP call.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          approvalId: { type: "string", description: "Approval id from backlog_poll_get or backlog_poll_list." },
          itemId: { type: "string", description: "Carrier item id from the poll wake payload." },
          decision: { type: "string", enum: ["approve", "deny", "escalate"], description: "Verdict to cast (approve/deny), or escalate to defer to a human." },
          needsHuman: { type: "boolean", description: "Set true to defer the poll to a human even when casting approve/deny." },
          confidence: { type: "number", minimum: 0, maximum: 1, description: "Confidence 0..1 for an owner-stage approve/deny; below threshold escalates to a human. Optional on escalate." },
          note: { type: "string", description: "Optional short rationale recorded on the poll and audit event; recommended on escalate." },
        },
      },
    },

];
