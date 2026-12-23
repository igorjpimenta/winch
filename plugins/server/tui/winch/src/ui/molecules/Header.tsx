import { Show } from "solid-js";
import { TextAttributes } from "@opentui/core";
import { theme, glyphs } from "../theme.ts";

export function Header(props: {
  baseUrl: string;
  status: string;
  cursor: number;
  agent?: string;
  compact?: boolean;
  rightExtra?: string;
}) {
  const statusColor = () => {
    if (props.status === "live") return theme.ok;
    if (props.status === "degraded") return theme.danger;
    if (props.status === "reconnecting" || props.status === "connecting") return theme.warn;
    return theme.muted;
  };
  return (
    <box
      flexDirection="row"
      width="100%"
      paddingX={1}
      justifyContent="space-between"
      alignItems="center"
      backgroundColor={theme.panelHeader}
      border={["bottom"]}
      borderColor={theme.borderSoft}
      flexShrink={0}
    >
      <box flexDirection="row" gap={1} alignItems="center">
        <text fg={theme.accent} attributes={TextAttributes.BOLD}>{glyphs.brand}</text>
        <text fg={theme.textStrong} attributes={TextAttributes.BOLD}>WINCH</text>
        <Show when={!props.compact}>
          <text fg={theme.dim}>/</text>
          <text fg={theme.muted}>operator console</text>
        </Show>
        <text fg={theme.border}>{glyphs.bar}</text>
        <text fg={theme.muted} wrapMode="none">{props.baseUrl}</text>
      </box>
      <box flexDirection="row" gap={1} alignItems="center" flexShrink={0}>
        <text fg={statusColor()} attributes={TextAttributes.BOLD}>{`${glyphs.dot} ${props.status}`}</text>
        <text fg={theme.dim}>·</text>
        <text fg={theme.muted}>{`evt ${props.cursor}`}</text>
        <Show when={props.rightExtra}>
          <text fg={theme.dim}>·</text>
          <text fg={theme.muted}>{props.rightExtra}</text>
        </Show>
        <Show when={!props.compact}>
          <Show when={props.agent}>
            <text fg={theme.dim}>·</text>
            <text fg={theme.dim}>{`@${props.agent}`}</text>
          </Show>
          <text fg={theme.border}>{glyphs.bar}</text>
          <text fg={theme.muted}><span style={{ fg: theme.accent, bold: true }}>Ctrl+P</span> palette</text>
        </Show>
      </box>
    </box>
  );
}
