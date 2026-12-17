import { theme } from "../../core/theme.ts";

export function SelectRow(props: {
  id: string;
  selected: boolean;
  activeFocus?: boolean;
  children: any;
  onSelect?: () => void;
}) {
  const bg = () => (props.selected ? (props.activeFocus ? theme.selection : theme.selectionDim) : undefined);
  return (
    <box
      id={props.id}
      flexDirection="row"
      width="100%"
      backgroundColor={bg()}
      onMouseUp={() => props.onSelect?.()}
    >
      <text fg={props.selected ? (props.activeFocus ? theme.accent : theme.muted) : theme.dim}>
        {props.selected ? "▌" : " "}
      </text>
      <box flexDirection="column" flexGrow={1} flexShrink={1}>
        {props.children}
      </box>
    </box>
  );
}
