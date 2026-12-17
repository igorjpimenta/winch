import { Show } from "solid-js";
import { TextAttributes } from "@opentui/core";
import { theme } from "../../core/theme.ts";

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
