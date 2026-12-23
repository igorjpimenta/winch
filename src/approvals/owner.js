// Approval target and epic-owner lookup for the ask gate.

import { HUMAN_AGENT } from "../identity/reserved.js";

const TARGET_KEYS = ["taskId", "itemId", "id", "storyId", "epicId"];

function targetFromObject(store, obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  for (const key of TARGET_KEYS) {
    const value = obj[key];
    if (typeof value !== "string" || value.trim() === "") continue;
    const item = store.item.get(value);
    if (item) return item.id;
  }
  return null;
}

export function extractApprovalTarget(store, args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return null;
  const top = targetFromObject(store, args);
  if (top) return top;
  const nested = args.args;
  if (nested && typeof nested === "object" && !Array.isArray(nested)) {
    return targetFromObject(store, nested);
  }
  return null;
}

function sessionBoundItem(store, origin) {
  if (!origin || typeof origin !== "object") return null;
  const harness = String(origin.harness ?? "").trim();
  const agent = String(origin.agent ?? "").trim();
  const session = String(origin.session ?? "").trim();
  if (!harness || !agent || !session) return null;
  return store.session?.boundItem?.({ harness, agent, session }) ?? null;
}

export function resolveApprovalOwner(store, args, origin) {
  const targetItemId = extractApprovalTarget(store, args);
  const candidateId = targetItemId ?? sessionBoundItem(store, origin);
  const item = candidateId ? store.item.get(candidateId) : null;
  const epicId = item?.kind === "epic" ? item.id : (item?.epic_id ?? null);
  const epic = epicId ? store.epic.get(epicId) : null;
  const createdBy = typeof epic?.created_by === "string" ? epic.created_by.trim() : "";
  const ownerAgent = createdBy && createdBy !== HUMAN_AGENT ? createdBy : null;
  const ownerHarness = ownerAgent ? (epic.assignee_harness?.trim?.() || "*") : null;
  return {
    targetItemId,
    scopeItemId: item?.id ?? null,
    epicId: epic?.id ?? null,
    ownerAgent,
    ownerHarness,
  };
}

export function ownerRouteAvailable(store, ownerHarness) {
  if (!ownerHarness) return false;
  const rows = store.webhook?.list?.({ topic: "dispatch" }) ?? [];
  return rows.some((row) => (
    row.state !== "disabled" && (ownerHarness === "*" || row.harness === ownerHarness)
  ));
}
