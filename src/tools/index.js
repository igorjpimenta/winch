// index.js — assembles the tool surface. Identity is never a tool param: the
// caller comes from the resolved identity, so no agent can act as another.
//
// Claim semantics are the store's CAS (`status='ready' AND assignee_harness=? AND
// assignee_agent=?`): a race loser gets `claim === null` and moves on. There is
// no blocking wait inside a tool call.

import { assertCleanTriple } from "../identity/index.js";
import { resolveRequestConfig } from "../config.js";
import { TOOL_DEFS } from "./definitions.js";
import { err } from "./shared.js";
import { accessAllowsTool, checkToolAccess } from "../capabilities/access.js";
import { createCapabilityTools } from "./capability.js";
import { createClaimTools } from "./claim.js";
import { createAcceptWakeTools } from "./accept-wake.js";
import { createAssignTools } from "./assign.js";
import { createDelegateTools } from "./delegate.js";
import { createPlanTools } from "./plan.js";
import { createReadTools } from "./read.js";
import { createReportTools } from "./report.js";

export { TOOL_DEFS } from "./definitions.js";
export { collectStoryArtifacts, renderReceiverPrompt } from "./shared.js";

export function createToolHandlers(store, logger) {
  const baseConfig = store.config;
  const handlers = {
    ...createCapabilityTools({ store, logger }),
    ...createClaimTools({ store, logger }),
    ...createAcceptWakeTools({ store, logger }),
    ...createAssignTools({ store, logger }),
    ...createDelegateTools({ store, logger }),
    ...createPlanTools({ store, logger }),
    ...createReadTools({ store, logger }),
    ...createReportTools({ store, logger }),
  };

  const verbDispatch = new Set([
    "backlog_capability_read",
    "backlog_capability_bind",
    "backlog_capability_prepare",
    "backlog_capability_admin",
  ]);

  async function handle(name, args, identity, meta = null, access = null) {
    assertCleanTriple(identity, `caller identity for ${name}`);
    const fn = handlers[name];
    if (!fn) return err(`unknown tool: ${name}`, "unknown_tool");
    if (access && !accessAllowsTool(access, name)) {
      return err(
        `tool "${name}" is not granted to profile ${access.profileName ?? "unknown"}`,
        "forbidden",
        { reason: "tool_not_granted" },
      );
    }
    if (!verbDispatch.has(name)) {
      const verdict = checkToolAccess(access, name, args);
      if (!verdict.ok) {
        return err(verdict.message, "forbidden", {
          reason: verdict.reason,
          ...(verdict.arg ? { arg: verdict.arg } : {}),
        });
      }
    }
    const cfg = resolveRequestConfig(baseConfig, meta);
    // Implicit session bind: an item-touching call binds the session to that
    // item, so a later POST /usage attributes to the last-touched item.
    try {
      const fromArgs = (typeof args?.taskId === "string" || typeof args?.id === "string" ||
        typeof args?.epicId === "string" || typeof args?.storyId === "string");
      const itemId = fromArgs
        ? (args?.taskId ?? args?.id ?? args?.epicId ?? args?.storyId)
        : null;
      if (fromArgs && itemId) {
        store.session.ensure({ harness: identity.harness, agentId: identity.agent, externalSessionId: identity.session, itemId, kind: "claim" });
      }
    } catch (e) {
      logger?.warn?.(`winch: session bind failed: ${e?.message}`);
    }
    return fn(args, identity, cfg, access);
  }

  return { TOOL_DEFS, handle };
}
