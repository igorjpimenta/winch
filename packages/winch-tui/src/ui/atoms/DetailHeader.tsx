import { Show } from "solid-js";
import { TextAttributes } from "@opentui/core";
import { theme, glyphs } from "../theme.ts";

export function DetailHeader(props: {
  kicker?: string;
  title: string;
  right?: string;
  accent?: string;
  rightColor?: string;
  onClick?: () => void;
}) {
  return (
    <box flexDirection="column" width="100%" gap={0} onMouseUp={props.onClick}>
      <box flexDirection="row" justifyContent="space-between" width="100%" gap={2} alignItems="center">
        <Show when={props.kicker}>
          <text fg={props.accent ?? theme.accent} attributes={TextAttributes.BOLD} wrapMode="word">
            {`${glyphs.brand} ${props.kicker}`}
          </text>
        </Show>
        <Show when={props.right}>
          <text fg={props.rightColor ?? theme.muted} bg={theme.chipBg}>
            {` ${props.right} `}
          </text>
        </Show>
      </box>
      <text fg={theme.textStrong} attributes={TextAttributes.BOLD} wrapMode="word">
        {props.title}
      </text>
    </box>
  );
}
