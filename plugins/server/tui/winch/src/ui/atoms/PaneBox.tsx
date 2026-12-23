import { Show } from "solid-js";
import { TextAttributes } from "@opentui/core";
import { theme, glyphs } from "../theme.ts";

export function PaneBox(props: {
  focused?: boolean;
  flexGrow?: number;
  width?: number | `${number}%`;
  title?: string;
  titleRight?: string;
  titleAccent?: string;
  children?: any;
  paddingX?: number;
}) {
  const accent = () => props.titleAccent ?? theme.accent;
  return (
    <box
      flexGrow={props.flexGrow}
      width={props.width}
      border
      borderStyle="rounded"
      borderColor={props.focused ? theme.borderFocus : theme.border}
      backgroundColor={theme.panel}
      flexDirection="column"
      overflow="hidden"
      paddingX={props.paddingX ?? 1}
    >
      <Show when={props.title}>
        <box
          flexDirection="row"
          width="100%"
          justifyContent="space-between"
          alignItems="center"
          paddingY={0}
          flexShrink={0}
          backgroundColor={props.focused ? theme.selectionDim : theme.panelHeader}
        >
          <text fg={props.focused ? accent() : theme.muted} attributes={TextAttributes.BOLD}>
            {`${glyphs.focusSoft} ${props.title}`}
          </text>
          <Show when={props.titleRight}>
            <text fg={theme.dim}>{props.titleRight}</text>
          </Show>
        </box>
      </Show>
      {props.children}
    </box>
  );
}
