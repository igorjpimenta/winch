import { theme } from "../../core/theme.ts";

export function Spinner(props: { label?: string }) {
  return (
    <box flexDirection="row" gap={1}>
      <text fg={theme.warn}>⠋</text>
      <text fg={theme.muted}>{props.label ?? "refreshing…"}</text>
    </box>
  );
}
