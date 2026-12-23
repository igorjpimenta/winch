import { For, Show } from "solid-js";
import { TextAttributes } from "@opentui/core";
import { theme } from "../theme.ts";

export function DetailLine(props: { label?: string; children?: any; color?: string; bold?: boolean }) {
  return (
    <box flexDirection="row" gap={1}>
      <Show when={props.label}>
        <text fg={theme.muted}>{`${props.label} `}</text>
      </Show>
      <text fg={props.color ?? theme.text} attributes={props.bold ? TextAttributes.BOLD : undefined} wrapMode="word">
        {props.children}
      </text>
    </box>
  );
}

export function DetailHeader(props: { kicker?: string; title: string; right?: string; onClick?: () => void }) {
  return (
    <box flexDirection="row" justifyContent="space-between" width="100%" gap={2} onMouseUp={props.onClick}>
      <text fg={theme.accent} attributes={TextAttributes.BOLD} wrapMode="word">
        {`${props.kicker ? `${props.kicker} ` : ""}${props.title}`}
      </text>
      <Show when={props.right}>
        <text fg={theme.muted}>{props.right}</text>
      </Show>
    </box>
  );
}

export function DetailSection(props: { title: string; children?: any; empty?: string }) {
  return (
    <box flexDirection="column" width="100%" marginTop={1}>
      <text fg={theme.accentAlt} attributes={TextAttributes.BOLD}>
        {props.title}
      </text>
      <Show when={props.children} fallback={<text fg={theme.dim}>{props.empty ?? "—"}</text>}>
        {props.children}
      </Show>
    </box>
  );
}

export function DetailScroll(props: { children?: any }) {
  return (
    <scrollbox flexGrow={1} width="100%" scrollY={true} scrollX={false}>
      <box flexDirection="column" width="100%" gap={0}>
        {props.children}
      </box>
    </scrollbox>
  );
}

export function KbdLine(props: { label: string; items: Array<{ key: string; label: string; disabled?: boolean; reason?: string | null }> }) {
  return (
    <box flexDirection="row" gap={2} flexWrap="wrap" marginTop={1}>
      <text fg={theme.muted}>{props.label}</text>
      <For each={props.items}>
        {(item) => (
          <text fg={item.disabled ? theme.dim : theme.text}>
            <span fg={item.disabled ? theme.dim : theme.accent}>{item.key}</span>
            {` ${item.label}${item.disabled && item.reason ? ` (${item.reason})` : ""}`}
          </text>
        )}
      </For>
    </box>
  );
}

export function Spinner(props: { label?: string }) {
  return (
    <box flexDirection="row" gap={1}>
      <text fg={theme.warn}>⠋</text>
      <text fg={theme.muted}>{props.label ?? "refreshing…"}</text>
    </box>
  );
}

export function EmptyState(props: { title: string; hint?: string; tone?: "muted" | "danger" }) {
  return (
    <box flexGrow={1} flexDirection="column" alignItems="center" justifyContent="center" paddingX={2} gap={1}>
      <text fg={props.tone === "danger" ? theme.danger : theme.muted}>{props.title}</text>
      <Show when={props.hint}>
        <text fg={theme.dim} wrapMode="word">{props.hint}</text>
      </Show>
    </box>
  );
}

export function SelectRow(props: {
  id: string;
  selected: boolean;
  activeFocus?: boolean;
  children: any;
  onSelect?: () => void;
}) {
  const bg = () => (props.selected ? (props.activeFocus ? theme.selection : theme.selectionDim) : undefined);
  return (
    <box
      id={props.id}
      flexDirection="row"
      width="100%"
      backgroundColor={bg()}
      onMouseUp={() => props.onSelect?.()}
    >
      <text fg={props.selected ? (props.activeFocus ? theme.accent : theme.muted) : theme.dim}>
        {props.selected ? "▌" : " "}
      </text>
      <box flexDirection="column" flexGrow={1} flexShrink={1}>
        {props.children}
      </box>
    </box>
  );
}
