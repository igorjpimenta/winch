import { Show } from "solid-js";
import { DialogPrompt } from "./ui/DialogPrompt.tsx";
import { DialogConfirm } from "./ui/DialogConfirm.tsx";
import { DialogAlert } from "./ui/DialogAlert.tsx";
import { formatTagsInput, describeActionResult } from "./actions.ts";

export function formatActionError(err: any) {
  if (!err) return null;
  if (typeof err === "string") return err;
  const status = err.status ? `HTTP ${err.status}` : null;
  const code = err.code ? String(err.code) : err.name ?? "error";
  const message = String(err.message ?? err);
  const extra = err.extra && typeof err.extra === "object" ? err.extra : {};
  const extraKeys = Object.keys(extra).filter((k) => extra[k] !== undefined && extra[k] !== null && k !== "message");
  const extraText = extraKeys.length ? ` {${extraKeys.map((k) => `${k}=${typeof extra[k] === "object" ? JSON.stringify(extra[k]) : String(extra[k])}`).join(", ")}}` : "";
  return `${code}${status ? ` (${status})` : ""}: ${message}${extraText}`;
}

export function makeHitlResolveDialog(row: any) {
  return {
    type: "form",
    action: "hitl-resolve",
    title: "Resolve HITL",
    subtitle: row.id,
    size: "large",
    infoLines: [
      `${row.title}`,
      `status ${row.status} · assignee ${row.assigneeHarness ?? "—"}:${row.assigneeAgent ?? "—"} · gate ${row.gateType ?? "hitl"}`,
      `artifacts: ${(row.artifacts ?? []).map((a: any) => a.label ?? a.uri ?? a.kind).join(", ") || "none"}`,
      `parked parents: ${(row.parents ?? []).map((p: any) => `${p.id} ${p.title}`).join(", ") || "none"}`,
      "Resolving closes this HITL child and frees its parked parents.",
    ],
    fields: [{ name: "note", label: "Note (optional)", value: "", placeholder: "resolved by operator", hint: "defaults to 'resolved by operator'" }],
    focusIndex: 0,
    data: { taskId: row.id, title: row.title, status: row.status },
    confirmLabel: "Resolve",
    destructive: true,
    pending: false,
    error: null,
    extraKeys: {},
  };
}

export function makeResumeDialog(row: any) {
  return {
    type: "confirm",
    action: "resume",
    title: "Resume gate",
    message: `Resume this blocked gate for ${row.id}?`,
    lines: [`${row.id} ${row.title}`, `status ${row.status} · gate ${row.gateType ?? "—"} · blocked ${row.blockedAt ? "yes" : "no"}`],
    data: { taskId: row.id, title: row.title },
    confirmLabel: "Resume",
    destructive: true,
    pending: false,
    error: null,
    extraKeys: {},
  };
}

export function makeAssignDialog(row: any) {
  return {
    type: "form",
    action: "assign",
    title: "Assign / unassign task",
    subtitle: row.id,
    size: "large",
    infoLines: [
      `${row.title} · status ${row.status}${row.status === "in_progress" ? " (in-progress reassign is refused by the daemon)" : ""}`,
      "blank agent unassigns; agent 'human' maps to the reserved human / human_in_the_loop pair; non-human assignments require a harness.",
    ],
    fields: [
      { name: "agent", label: "Agent", value: row.assigneeAgent ?? "", placeholder: "builder — blank unassigns, human for review", hint: "blank = unassign" },
      { name: "harness", label: "Harness", value: row.assigneeHarness ?? "", placeholder: "required for non-human", hint: "required unless agent is human or blank" },
      { name: "tags", label: "Tags", value: formatTagsInput(row.tags), placeholder: "comma-separated tags, e.g. docs, backend", hint: "replaces assignment tags" },
    ],
    focusIndex: 0,
    data: { id: row.id, title: row.title, status: row.status },
    confirmLabel: "Assign",
    destructive: true,
    pending: false,
    error: null,
    extraKeys: {},
  };
}

export function makeWebhookTestDialog(row: any) {
  const topic = row.topic ?? "dispatch";
  return {
    type: "confirm",
    action: "webhook-test",
    title: "Test webhook endpoint",
    message: `Send a ping to ${topic}/${row.id}?`,
    lines: [
      `url ${row.url ?? row.hostPath ?? "—"}`,
      `harness ${row.harness ?? "—"} · executor ${row.executorId ?? "—"} · state ${row.state ?? "—"}`,
      "The result opens in a per-target dialog; bearer values are never shown.",
    ],
    data: { topic, id: row.id, harness: row.harness ?? null },
    confirmLabel: "Send test",
    destructive: false,
    pending: false,
    error: null,
    extraKeys: {},
  };
}

export function makeWebhookRevokeDialog(row: any, opts: { nested?: boolean } = {}) {
  const topic = row.topic ?? "dispatch";
  return {
    type: "confirm",
    action: "webhook-revoke",
    title: "Revoke webhook endpoint",
    message: `Revoke ${topic}/${row.id}? This removes the subscription.`,
    lines: [
      `url ${row.url ?? row.hostPath ?? "—"}`,
      `harness ${row.harness ?? "—"} · state ${row.state ?? "—"}`,
      "Revoking is destructive and confirmed explicitly.",
    ],
    data: { topic, id: row.id, harness: row.harness ?? null, nested: Boolean(opts.nested) },
    confirmLabel: "Revoke",
    destructive: true,
    pending: false,
    error: null,
    extraKeys: {},
  };
}

export function makeCapabilityVerbDialog(opts: { row?: any; capabilities?: any; capability?: string; verb?: string; args?: string } = {}) {
  const row = opts.row;
  const catalog = Array.isArray(opts.capabilities?.capabilities) ? opts.capabilities.capabilities : [];
  const catalogLines = catalog.map((c: any) => {
    const verbs = (c.verbs ?? []).map((v: any) => v.verb).join(", ") || "(no verbs)";
    return `${c.enabled === false ? "off " : ""}${c.name}: ${verbs}`;
  });
  return {
    type: "form",
    action: "capability-verb",
    title: "Run capability verb",
    subtitle: row?.id ?? "capability",
    size: "large",
    infoLines: [
      "Invokes the same capability or plugin verb as the agent MCP tool after validating capability, verb, item, and args.",
      ...(catalogLines.length ? ["available from /operator/capabilities:", ...catalogLines] : ["capability catalog unavailable — enter capability and verb from the daemon docs"]),
      "args must be a JSON object matching the verb's declared args schema; itemId is required for item-scoped verbs.",
    ],
    fields: [
      { name: "capability", label: "Capability", value: opts.capability ?? "", placeholder: catalog[0]?.name ?? "repo", hint: "e.g. repo or a plugin capability", required: true },
      { name: "verb", label: "Verb", value: opts.verb ?? "", placeholder: "bind, read, pr_open …", hint: "declared verb name", required: true },
      { name: "itemId", label: "Item ID (optional)", value: row?.id ?? "", placeholder: "ITM-... — required for item-scoped verbs", hint: "prefilled from selected row; blank for repo-level verbs" },
      { name: "args", label: "Args (JSON object)", value: opts.args ?? "{}", placeholder: '{"remote":"https://github.com/acme/site.git"}', hint: "JSON object for the verb args schema" },
    ],
    focusIndex: 0,
    data: { capability: opts.capability ?? "", verb: opts.verb ?? "", itemId: row?.id ?? null, title: row?.title ?? null },
    confirmLabel: "Run verb",
    destructive: true,
    pending: false,
    error: null,
    extraKeys: {},
  };
}

export function makeWebhookTestResult(descriptor: any, result: any) {
  const described = describeActionResult("webhook-test", result, descriptor.data ?? {});
  const failed = described.failed ?? [];
  return {
    type: "result",
    action: null,
    resultKind: "webhook-test",
    title: "Webhook test result",
    subtitle: `${result?.results?.length ?? 0} target(s)`,
    message: described.message,
    lines: described.lines,
    tone: described.kind === "success" ? "success" : "warning",
    data: { ...descriptor.data, results: result?.results ?? [], failed },
    extraHints: failed.length ? [{ key: "W", label: "revoke failed endpoint" }] : [],
    extraKeys: failed.length ? { W: "revoke-failed", w: "revoke-failed" } : {},
    pending: false,
    error: null,
  };
}

export function makeCapabilityVerbResult(descriptor: any, result: any) {
  const data = descriptor.data ?? {};
  const described = describeActionResult("capability-verb", result, {
    capability: data.capability ?? "",
    verb: data.verb ?? "",
    itemId: data.itemId ?? null,
  });
  return {
    type: "result",
    action: null,
    resultKind: "capability-verb",
    title: "Capability verb result",
    subtitle: `${data.capability ?? "capability"}.${data.verb ?? "verb"}${data.itemId ? ` · ${data.itemId}` : ""}`,
    message: described.message,
    lines: described.lines,
    tone: "success",
    data: { ...data, result },
    extraKeys: {},
    pending: false,
    error: null,
  };
}

export function ActionModal(props: { modal: any; onInput: (name: string, value: string) => void }) {
  const modal = () => props.modal;
  return (
    <Show when={modal()}>
      <Show when={modal().type === "form"}>
        <DialogPrompt
          title={modal().title}
          subtitle={modal().subtitle}
          size={modal().size ?? "large"}
          fields={modal().fields ?? []}
          focusIndex={modal().focusIndex ?? 0}
          onInput={props.onInput}
          infoLines={modal().infoLines}
          errorText={formatActionError(modal().error)}
          pending={Boolean(modal().pending)}
          confirmLabel={modal().confirmLabel}
          destructive={Boolean(modal().destructive)}
          extraHints={modal().extraHints}
        />
      </Show>
      <Show when={modal().type === "confirm"}>
        <DialogConfirm
          title={modal().title}
          message={modal().message}
          lines={modal().lines}
          confirmLabel={modal().confirmLabel}
          destructive={Boolean(modal().destructive)}
          pending={Boolean(modal().pending)}
          errorText={formatActionError(modal().error)}
          extraHints={modal().extraHints}
        />
      </Show>
      <Show when={modal().type === "result"}>
        <DialogAlert
          title={modal().title}
          subtitle={modal().subtitle}
          tone={modal().tone}
          message={modal().message}
          lines={modal().lines}
          extraHints={modal().extraHints}
          footerNote={modal().pending ? "action in flight — request continues on daemon" : undefined}
        />
      </Show>
    </Show>
  );
}
