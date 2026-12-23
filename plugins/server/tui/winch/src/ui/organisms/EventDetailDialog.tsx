import { For, Show } from "solid-js";
import { TextAttributes } from "@opentui/core";
import { useTerminalDimensions } from "@opentui/solid";
import { DialogFrame, DialogFooterHints } from "../molecules/DialogFrame.tsx";
import { theme } from "../theme.ts";
import { formatClock } from "../format.ts";

export function eventDetailLinks(ev: any) {
  const links: Array<{ id: string; label: string; kind?: string; title?: string; status?: string; epicId?: string; storyId?: string; parentId?: string; terminal?: boolean }> = [];
  const seen = new Set<string>();
  const push = (id: string | null | undefined, meta: any = {}) => {
    if (!id || seen.has(id)) return;
    seen.add(id);
    links.push({ id, ...meta });
  };
  if (ev?.item?.id) {
    const kind = ev.item.kind ?? "task";
    push(ev.item.id, {
      label: `${String(kind).toUpperCase()} ${ev.item.id} ${ev.item.title ?? ""}`,
      kind,
      title: ev.item.title ?? "",
      status: ev.item.status ?? null,
      epicId: ev.epicId ?? null,
      storyId: ev.storyId ?? null,
      parentId: kind === "task" ? ev.storyId ?? null : kind === "story" ? ev.epicId ?? null : null,
      terminal: ["done", "cancelled"].includes(ev.item.status),
    });
  }
  if (ev?.task?.id) {
    push(ev.task.id, {
      label: `TASK ${ev.task.id} ${ev.task.title ?? ""}`,
      kind: "task",
      title: ev.task.title ?? "",
      status: ev.item?.status ?? null,
      epicId: ev.epicId ?? null,
      storyId: ev.storyId ?? null,
      parentId: ev.storyId ?? null,
    });
  }
  for (const u of ev?.unblocked ?? []) {
    push(u.id, { label: `UNBLOCKED ${u.id}`, kind: "task", status: "ready", assigneeAgent: u.assigned ?? null, assigneeHarness: u.assigneeHarness ?? null });
  }
  return links;
}

export function EventDetailDialog(props: {
  event: any;
  links: ReturnType<typeof eventDetailLinks>;
  selectedLink: number;
  onSelectLink: (index: number) => void;
  onJumpLink: (link: any) => void;
}) {
  const ev = () => props.event ?? {};
  const envelope = () => {
    try { return JSON.stringify(ev(), null, 2); } catch { return String(ev()); }
  };
  const dimensions = useTerminalDimensions();
  const bodyHeight = () => Math.max(8, Math.min(28, dimensions().height - 11));
  return (
    <DialogFrame
      title={`EVENT #${ev().id ?? "—"} ${ev().kind ?? ""}`}
      subtitle={ev().at ? formatClock(ev().at) : ""}
      size="large"
      footer={
        <DialogFooterHints
          hints={[
            { key: "↑↓", label: "select item link" },
            { key: "Enter", label: "jump to item in Backlog" },
            { key: "Esc", label: "close" },
          ]}
        />
      }
    >
      <scrollbox width="100%" height={bodyHeight()} scrollY={true} scrollX={false}>
        <box gap={1} width="100%">
        <box border borderStyle="rounded" borderColor={theme.border} backgroundColor={theme.panelAlt} paddingX={1} width="100%">
          <box flexDirection="column">
            <text fg={theme.text} wrapMode="word">{`${ev().item?.kind ?? "item"} ${ev().item?.id ?? "—"} ${ev().item?.title ?? ""}`}</text>
            <text fg={theme.muted}>{`${ev().fromStatus ?? "—"} → ${ev().toStatus ?? "—"} · actor @${ev().actor ?? "unknown"}${ev().actorHarness ? ` (${ev().actorHarness})` : ""}`}</text>
            <Show when={ev().note}>
              <text fg={theme.text} wrapMode="word">{`note: ${ev().note}`}</text>
            </Show>
            <text fg={theme.muted}>{`story ${ev().storyId ?? "—"} · epic ${ev().epicId ?? "—"}`}</text>
            <Show when={ev().task}>
              <text fg={theme.muted} wrapMode="word">{`task ${ev().task.id ?? "—"} ${ev().task.title ?? ""} · story ${ev().task.story ?? "—"} · epic ${ev().task.epic ?? "—"}`}</text>
            </Show>
          </box>
        </box>
        <text fg={theme.accentAlt} attributes={TextAttributes.BOLD}>ITEM LINKS (jump to Backlog)</text>
        <Show when={props.links.length > 0} fallback={<text fg={theme.dim}>No item links in this event.</text>}>
          <For each={props.links}>
            {(link, idx) => (
              <box
                flexDirection="row"
                gap={1}
                backgroundColor={idx() === props.selectedLink ? theme.selection : undefined}
                onMouseUp={() => { props.onSelectLink(idx()); props.onJumpLink(link); }}
              >
                <text fg={idx() === props.selectedLink ? theme.accent : theme.dim}>{idx() === props.selectedLink ? "▌" : " "}</text>
                <text fg={theme.accent}>{link.id}</text>
                <text fg={theme.text}>{link.label.replace(`${link.id}`, "").trim() || link.kind || "item"}</text>
              </box>
            )}
          </For>
        </Show>
        <Show when={(ev().unblocked ?? []).length > 0}>
          <text fg={theme.muted}>{`unblocked: ${(ev().unblocked ?? []).map((u: any) => u.id).join(", ")}`}</text>
        </Show>
        <text fg={theme.accentAlt} attributes={TextAttributes.BOLD}>ENVELOPE</text>
        <box border borderStyle="rounded" borderColor={theme.border} backgroundColor={theme.panelAlt} paddingX={1} width="100%">
          <text fg={theme.muted} wrapMode="word">{envelope()}</text>
        </box>
        </box>
      </scrollbox>
    </DialogFrame>
  );
}
