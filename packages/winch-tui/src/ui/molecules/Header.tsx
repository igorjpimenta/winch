import { Show } from "solid-js";
import { TextAttributes } from "@opentui/core";
import { theme } from "../../core/theme.ts";

export function Header(props: {
  baseUrl: string;
  status: string;
  cursor: number;
  rightExtra?: string;
}) {
  const statusColor = () => {
    if (props.status === "live") return theme.ok;
    if (props.status === "degraded") return theme.danger;
    if (props.status === "reconnecting" || props.status === "connecting") return theme.warn;
    return theme.muted;
  };
  return (
    <box flexDirection="row" width="100%" paddingX={1} justifyContent="space-between" backgroundColor={theme.bg}>
      <box flexDirection="row" gap={2} alignItems="center">
        <text fg={theme.accent} attributes={TextAttributes.BOLD}>winch-tui</text>
        <text fg={theme.muted}>{props.baseUrl}</text>
        <text fg={statusColor()}>{`● ${props.status}`}</text>
        <text fg={theme.muted}>{`evt ${props.cursor}`}</text>
        <Show when={props.rightExtra}>
          <text fg={theme.muted}>{props.rightExtra}</text>
        </Show>
      </box>
      <box flexDirection="row" gap={2}>
        <text fg={theme.muted}><span fg={theme.accent}>Ctrl+P</span> palette</text>
        <text fg={theme.muted}><span fg={theme.accent}>?</span> help</text>
      </box>
    </box>
  );
}
