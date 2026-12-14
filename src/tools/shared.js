// shared.js — the pieces every tool handler needs: result shapes, note
// clamping, and the store-derived handoff text.

import { HUMAN_HARNESS } from "../reserved.js";
import { consumersFor } from "../webhook/delivery.js";
import { describeUnmet } from "../capabilities/index.js";

export function ok(text, details) {
  return { content: [{ type: "text", text }], details };
}

export function err(text, reason, extra = {}) {
  return {
    content: [{ type: "text", text }],
    details: { status: "rejected", reason, ...extra },
    isError: true,
  };
}

// Tool handlers carry internal `details`; MCP results do not. Keep the
// protocol error bit without leaking bookkeeping into the content.
export function toMcpResult(res) {
  return res?.isError
    ? { content: res.content, isError: true }
    : { content: res.content };
}

export function clampNote(s, max = 2000) {
  if (typeof s !== "string") return null;
  return s.length > max ? s.slice(0, max) + "…" : s;
}

// no_route: dispatch only offers admissions to harnesses that have an enabled
// subscription (the pump's `reachable` set), and delivery fans out through the
// same `consumersFor` predicate — so an assignment whose harness matches no
// subscription can never be woken, however healthy the dispatch server looks.
// The reserved human harness never routes by design, so it never warns.
export function noRouteWarning(store, harness) {
  if (!harness || harness === HUMAN_HARNESS) return null;
  if (consumersFor(store, harness).length > 0) return null;
  return {
    code: "no_route",
    harness,
    message:
      `no enabled dispatch subscription matches harness "${harness}"; ` +
      `this assignment is ready but unroutable. Register a receiver first: ` +
      `winch webhook register --topic dispatch --harness ${harness} --url <receiver-url> --bearer <token> ` +
      `or run the harness plugin with WINCH_EXECUTOR_ID + WINCH_WEBHOOK_BEARER ` +
      `(WINCH_DISPATCH_URL must match the port winch webhook serve is listening on, default 38293).`,
  };
}

// Read-time dispatch state for one item. A live admission with zero enabled
// consumers is unroutable, not merely queued: surfacing that distinction is
// what keeps a stalled wake from reading as ordinary waiting work.
export function dispatchState(store, itemId) {
  const rows = store.admission.forItem(itemId);
  if (rows.length === 0) return null;
  return rows.map((row) => {
    const consumers = consumersFor(store, row.harness).length;
    const unroutable = row.status === "queued" && consumers === 0;
    return {
      admissionId: row.id,
      kind: row.kind,
      state: unroutable ? "unroutable" : row.status,
      status: row.status,
      harness: row.harness,
      agent: row.agent_id,
      routable: consumers > 0,
      consumers,
      attempts: row.offers,
      attemptNo: row.attempt_no,
      createdAt: row.created_at,
      offeredAt: row.offered_at,
      leaseEpoch: row.lease_epoch,
    };
  });
}

// Plan-time variant: nothing is assigned yet, but every wake the plan will
// produce (assignment, epic-creator fan-out) needs at least one subscription
// to exist. With zero subscriptions the whole pipeline is inert.
export function noSubscriptionWarning(store) {
  if (store.webhook.harnesses({ topic: "dispatch" }).length > 0) return null;
  return {
    code: "no_route",
    harness: null,
    message:
      `no dispatch subscriptions are registered; assigned rows will queue but nothing can deliver a wake. ` +
      `Register a receiver first: ` +
      `winch webhook register --topic dispatch --harness <harness> --url <receiver-url> --bearer <token> ` +
      `or run the harness plugin with WINCH_EXECUTOR_ID + WINCH_WEBHOOK_BEARER ` +
      `(WINCH_DISPATCH_URL must match the port winch webhook serve is listening on, default 38293).`,
  };
}

// A declaration the deployment cannot serve will never become ready, so the
// plan must say so now rather than at the assign that refuses it. "unbound" is
// excluded: that is the normal state between plan and the operator's bind.
export function capabilityWarning(missing) {
  if (!missing.length) return null;
  return {
    code: "capability_unmet",
    capabilities: [...new Set(missing.map((m) => m.name))],
    message: `declared capabilities this deployment cannot satisfy: ${describeUnmet(missing)}`,
  };
}

// One warning keeps the established `warning` shape; two need a list, because
// a plan can be both unroutable and unable to satisfy a declaration.
export function warningFields(list) {
  const warnings = list.filter(Boolean);
  if (warnings.length === 0) return {};
  if (warnings.length === 1) return { warning: warnings[0] };
  return { warnings };
}

// Artifacts upstream tasks recorded on this story: addArtifact events,
// explicit artifact rows, and done-result artifact lists, deduped.
export function collectStoryArtifacts(store, storyId) {
  const out = new Set();
  const story = store.item.get(storyId);
  if (!story) return [];
  const tasks = store.item.tree(storyId).filter((r) => r.kind === "task");
  for (const t of tasks) {
    for (const e of store.event.listFor(t.id)) {
      if (typeof e.note === "string" && e.note.startsWith("artifact:")) {
        out.add(e.note.slice("artifact:".length).trim());
      }
    }
    for (const a of store.artifact.listFor(t.id)) out.add(a.uri);
    const m = t.result_summary ? t.result_summary.match(/\nartifacts: (.+)$/) : null;
    if (m) for (const a of m[1].split(",")) out.add(a.trim());
  }
  return [...out].filter(Boolean);
}

// Rendered exclusively from store rows (task/story/epic/artifact events).
// No session history, call params, or conversation content can enter this
// string — that is the handoff contract: a receiver prompt is a projection
// of the store, nothing else.
export function renderReceiverPrompt({ task, story, epic, artifacts }) {
  const parts = [
    `# Task: ${task.title}`,
    task.description ? `## Context\n${task.description}` : null,
    `## Acceptance\n${story?.acceptance ?? "(none recorded)"}`,
    `## Upstream artifacts\n${artifacts.length ? artifacts.map((a) => `- ${a}`).join("\n") : "(none yet)"}`,
    `## Parent\n${epic?.title ?? "(none)"} — ${story?.title ?? "(none)"}`,
    `## PR protocol (mandatory when opening a pull request)\n` +
    `1. PR body MUST contain:\n` +
    `   Backlog: <epic-id>\n` +
    `   Backlog-Task: <this task id>\n` +
    `2. Attach the PR while in_progress — never at done:\n` +
    `   backlog_update({ taskId, addArtifact: "<pr-url>", addArtifactKind: "pr" })\n` +
    `   This spawns the human review child and parks this task on it.\n` +
    `3. Never call backlog_done while a HITL child is open — the human merge\n` +
    `   resolves the child; merge-detect then closes this task.`,
  ];
  return parts.filter(Boolean).join("\n\n");
}
