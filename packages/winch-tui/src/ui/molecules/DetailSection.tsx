import { Show } from "solid-js";
import { TextAttributes } from "@opentui/core";
import { theme, glyphs } from "../theme.ts";

export function DetailSection(props: { title: string; children?: any; empty?: string; accent?: string }) {
  return (
    <box flexDirection="column" width="100%" marginTop={1}>
      <text fg={props.accent ?? theme.accentAlt} attributes={TextAttributes.BOLD}>
        {`${glyphs.focusSoft} ${props.title}`}
      </text>
      <Show when={props.children} fallback={<text fg={theme.dim}>{props.empty ?? "—"}</text>}>
        {props.children}
      </Show>
    </box>
  );
}
