import { Show } from "solid-js";
import { theme } from "../../core/theme.ts";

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
