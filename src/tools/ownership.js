// ownership.js — the ownership precondition shared by direct and dispatched
// tools. A profile may bypass ownership only through its own bypassOwnership
// flag (or full access); otherwise the item's assignee must match the caller.
import { canBypassOwnership } from "../profiles/access.js";

export function ownershipGate({ access, item, identity, allowUnassigned = false }) {
  if (canBypassOwnership(access)) return { ok: true };
  const owner = item?.assignee_agent ?? null;
  if (allowUnassigned && !owner) return { ok: true };
  if (owner === identity.agent) return { ok: true };
  return { ok: false, owner };
}
