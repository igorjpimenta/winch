import { createEffect } from "solid-js";
import { theme } from "../theme.ts";

export function ScrollList(props: {
  selectedId?: string | null;
  children?: any;
  flexGrow?: number;
  height?: number;
  width?: number;
  focused?: boolean;
}) {
  let scrollRef: any;
  createEffect(() => {
    const id = props.selectedId;
    if (!id || !scrollRef) return;
    queueMicrotask(() => {
      try {
        scrollRef?.scrollChildIntoView(id, { align: "nearest" });
      } catch { /* layout pending */ }
    });
  });
  return (
    <scrollbox
      ref={(el: any) => { scrollRef = el; }}
      flexGrow={props.flexGrow ?? 1}
      height={props.height}
      width={props.width}
      scrollY={true}
      scrollX={false}
      border={props.focused ? ["left"] : undefined}
      borderColor={props.focused ? theme.accent : theme.border}
    >
      {props.children}
    </scrollbox>
  );
}

export function PaneBox(props: {
  focused?: boolean;
  flexGrow?: number;
  width?: number | `${number}%`;
  title?: string;
  children?: any;
  paddingX?: number;
}) {
  return (
    <box
      flexGrow={props.flexGrow}
      width={props.width}
      border
      borderStyle="single"
      borderColor={props.focused ? theme.accent : theme.border}
      backgroundColor={theme.panel}
      flexDirection="column"
      overflow="hidden"
      paddingX={props.paddingX ?? 1}
    >
      {props.children}
    </box>
  );
}
