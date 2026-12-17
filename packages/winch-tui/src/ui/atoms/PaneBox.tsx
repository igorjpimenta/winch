import { theme } from "../../core/theme.ts";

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
