import { Show } from "solid-js";
import { theme } from "../../core/theme.ts";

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
