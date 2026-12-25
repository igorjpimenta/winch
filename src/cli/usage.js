export const USAGE = `usage: winch <command>

  serve --mcp stdio|http [--port N] [--host H] [--config JSON|PATH]
                                      serve the backlog tools over MCP stdio or Streamable HTTP
                                      (stdio harness from WINCH_HARNESS env only; agent+session stamped per call)
  watch                                  one watcher tick (JSON manifest on stdout)
  resume <taskId> [--actor <name>]       resolve a human gate: blocked → ready
  next                                   list the current ready queue
  hitl [--status S]                      list the human-in-the-loop queue (review children and escalated human approval polls)
  hitl resolve <itemId> [--approve|--deny] [--note N]
                                         decide an escalated approval poll (mirroring to the owner when routable), or close an artifact HITL child (--note only)
  hitl stats [--since-ms N]              approval telemetry: outcomes, escalation reasons, denial splits and human resolution time
  doctor [--fix]                         diagnose plugin pins and installed package versions; --fix installs exact pins
  plugins <namespace> <subcommand> …     plugin-provided commands (e.g. plugins github login|status|logout)
  webhook serve [--port N] [--host H] [--config JSON|PATH]  serve dispatch registration, recovery and the wake pump
  webhook bearer                           generate a dispatch bearer
  webhook register --topic T [--harness H] [--executor E] --url U [--id I] [--bearer B] [--timeout-ms N]
                                           register or replace a webhook subscription
  webhook list [--topic T] [--harness H]  list webhook subscriptions (bearer redacted)
  webhook deliveries [--status S] [--admission ID] [--consumer ID] [--limit N]
                                           list per-consumer delivery ledger rows
  webhook revoke [--topic T] --id I       remove a webhook subscription
  webhook test [--topic T] [--harness H] [--id I]
                                           POST a ping to webhook subscriptions
  capability list                          list capabilities: what each adds, its toggle, and how a declaration is satisfied
  capability set <name> [--enabled|--disabled] [--config JSON|PATH]
                                           toggle a capability or replace its settings
  capability provision <name> --item ID    create a layer the item is missing
  profile token add --profile NAME [--name LABEL]  mint a hashed profile token for ~/.winch/profiles.yaml
  profile token list                          list profile tokens (hash and secret redacted)
  profile token revoke <id>                   revoke a profile token immediately
  capability repo bind (--item|--story|--epic) ID --remote URL|KEY [--base B] [--branch N] [--force]
                                           bind tasks to a remote; no clone happens here
  capability repo show --item ID           what one task is bound to, and whether a worktree exists
  capability repo list [--item|--story|--epic ID] [--remote KEY]
                                           every binding, with the live tree and dirty state
  capability repo check (--item|--story|--epic) ID  resolve the remote and base without cloning
  capability repo checkout (--item|--story|--epic) ID [--force]
                                           clone or fetch the shared clone, add the worktree
  capability repo prune [--older-than-ms N] [--dry-run] [--force]
                                           delete clones no task is bound to; keeps unpushed work
  capability repo remote add --remote URL  record a remote before any task exists
  capability repo remote list              repositories, their clones and unpushed branches`;
