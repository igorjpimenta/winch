import { Show } from "solid-js";
import { TextAttributes } from "@opentui/core";
import { theme, glyphs } from "../theme.ts";

export function EmptyState(props: { title: string; hint?: string; tone?: "muted" | "danger" }) {
  const color = () => (props.tone === "danger" ? theme.danger : theme.muted);
  return (
    <box flexGrow={1} flexDirection="column" alignItems="center" justifyContent="center" paddingX={2} gap={1}>
      <text fg={props.tone === "danger" ? theme.danger : theme.border}>{props.tone === "danger" ? glyphs.cross : "◇"}</text>
      <text fg={color()} attributes={TextAttributes.BOLD} wrapMode="word">{props.title}</text>
      <Show when={props.hint}>
        <text fg={theme.dim} wrapMode="word">{props.hint}</text>
      </Show>
    </box>
  );
}
