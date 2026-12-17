import { Show } from "solid-js";
import { TextAttributes } from "@opentui/core";
import { theme } from "../../core/theme.ts";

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
