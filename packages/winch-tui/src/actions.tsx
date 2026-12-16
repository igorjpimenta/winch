import { Show } from "solid-js";
import { DialogPrompt } from "./ui/DialogPrompt.tsx";
import { DialogConfirm } from "./ui/DialogConfirm.tsx";
import { DialogAlert } from "./ui/DialogAlert.tsx";
import { formatCapabilitiesInput, describeActionResult } from "./actions.ts";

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
      { name: "capabilities", label: "Capabilities", value: formatCapabilitiesInput(row.capabilities), placeholder: "comma-separated tags, e.g. review, docs", hint: "replaces tags" },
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

export function makeMergeDialog(opts: { row?: any; repoPath?: string | null } = {}) {
  const row = opts.row;
  return {
    type: "form",
    action: "merge-detect",
    title: "Merge-detect preview",
    subtitle: "dry run",
    size: "large",
    infoLines: [
      `repo action runs on the winch daemon host against an absolute existing git worktree root.`,
      "The first request is a dry-run preview; applying is a second confirmation.",
    ],
    fields: [
      {
        name: "repoPath",
        label: "Repo path (path on winch daemon host)",
        value: opts.repoPath ?? "",
        placeholder: "/srv/winch-repo",
        hint: "required · absolute",
        required: true,
      },
    ],
    focusIndex: 0,
    data: { repoPath: opts.repoPath ?? "", taskId: row?.id ?? null, epicId: row?.epicId ?? null, title: row?.title ?? null, dryRun: true },
    confirmLabel: "Preview (dry run)",
    destructive: false,
    pending: false,
    error: null,
    extraKeys: {},
  };
}

export function makeMergeApplyConfirm(opts: { repoPath: string; row?: any }) {
  return {
    type: "confirm",
    action: "merge-detect",
    title: "Apply merge outcomes",
    message: "Apply merge-detect for real? This updates item statuses from PR merge outcomes.",
    lines: [
      `repoPath ${opts.repoPath}`,
      "Preview is advisory; the apply request re-collects PRs before mutating.",
      "A repo lock blocks concurrent merge-detect/release-epic requests on the same repo (409 action_in_progress).",
    ],
    data: { repoPath: opts.repoPath, dryRun: false, taskId: opts.row?.id ?? null, epicId: opts.row?.epicId ?? null },
    confirmLabel: "Apply merges",
    destructive: true,
    pending: false,
    error: null,
    extraKeys: {},
  };
}

export function makeReleaseDialog(opts: { row?: any; repoPath?: string | null } = {}) {
  const row = opts.row;
  return {
    type: "form",
    action: "release-epic",
    title: "Release epic",
    subtitle: row?.epicId ?? "epic",
    size: "large",
    infoLines: [
      `repo action runs on the winch daemon host against an absolute existing git worktree root.`,
      "Creates the release branch/notes and opens a PR; the request is not auto-retried if the connection drops.",
    ],
    fields: [
      { name: "repoPath", label: "Repo path (path on winch daemon host)", value: opts.repoPath ?? "", placeholder: "/srv/winch-repo", hint: "required · absolute", required: true },
      { name: "epicId", label: "Epic ID", value: row?.epicId ?? "", placeholder: "ITM-...", hint: "required", required: true },
      { name: "taskId", label: "Task ID (optional)", value: row?.id ?? "", placeholder: "defaults to epic selection", hint: "optional" },
      { name: "version", label: "Version (optional)", value: "", placeholder: "e.g. 2026.12.0", hint: "optional" },
      { name: "base", label: "Base branch", value: "main", placeholder: "main", hint: "defaults to main" },
    ],
    focusIndex: 0,
    data: { repoPath: opts.repoPath ?? "", epicId: row?.epicId ?? null, taskId: row?.id ?? null, title: row?.title ?? null },
    confirmLabel: "Release epic",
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

export function makeMergePreviewResult(descriptor: any, result: any) {
  const described = describeActionResult("merge-detect", result, descriptor.data ?? {});
  return {
    type: "result",
    action: null,
    resultKind: "merge-preview",
    title: "Merge-detect preview",
    subtitle: "dry run",
    message: described.message,
    lines: described.lines,
    tone: "success",
    data: { ...descriptor.data, result },
    extraHints: [{ key: "A", label: "apply merges" }],
    extraKeys: { A: "apply-merge", a: "apply-merge" },
    pending: false,
    error: null,
  };
}

export function makeMergeApplyResult(descriptor: any, result: any) {
  const described = describeActionResult("merge-detect", result, descriptor.data ?? {});
  return {
    type: "result",
    action: null,
    resultKind: "merge-applied",
    title: "Merge-detect applied",
    subtitle: "applied",
    message: described.message,
    lines: described.lines,
    tone: "success",
    data: { ...descriptor.data, result },
    extraKeys: {},
    pending: false,
    error: null,
  };
}

export function makeReleaseResult(descriptor: any, result: any) {
  const described = describeActionResult("release-epic", result, descriptor.data ?? {});
  return {
    type: "result",
    action: null,
    resultKind: "release-epic",
    title: "Release epic result",
    subtitle: result?.epicId ?? descriptor.data?.epicId ?? "",
    message: described.message,
    lines: described.lines,
    tone: "success",
    data: { ...descriptor.data, result },
    extraHints: [],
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
