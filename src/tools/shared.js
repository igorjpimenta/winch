// shared.js — the pieces every tool handler needs: result shapes, note
// clamping, and the store-derived handoff text.

import { HUMAN_HARNESS } from "../identity/reserved.js";
import { consumersFor } from "../dispatch/delivery.js";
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

// Rendered exclusively from store rows (task/story/epic/events).
// No session history, call params, or conversation content can enter this
// string — that is the handoff contract: a receiver prompt is a projection
// of the store, nothing else.
export function renderReceiverPrompt({ task, story, epic }) {
  const parts = [
    `# Task: ${task.title}`,
    task.description ? `## Context\n${task.description}` : null,
    `## Acceptance\n${story?.acceptance ?? "(none recorded)"}`,
    `## Parent\n${epic?.title ?? "(none)"} — ${story?.title ?? "(none)"}`,
  ];
  return parts.filter(Boolean).join("\n\n");
}
