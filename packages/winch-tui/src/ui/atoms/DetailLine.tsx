import { Show } from "solid-js";
import { TextAttributes } from "@opentui/core";
import { theme } from "../theme.ts";

export function DetailLine(props: { label?: string; children?: any; color?: string; bold?: boolean }) {
  return (
    <box flexDirection="row" gap={1} width="100%">
      <Show when={props.label}>
        <box width={12} flexShrink={0}>
          <text fg={theme.dim}>{props.label}</text>
        </box>
      </Show>
      <text
        fg={props.color ?? theme.text}
        attributes={props.bold ? TextAttributes.BOLD : undefined}
        wrapMode="word"
        flexGrow={1}
        flexShrink={1}
      >
        {props.children}
      </text>
    </box>
  );
}
