import { theme, glyphs } from "../theme.ts";

export function SelectRow(props: {
  id: string;
  selected: boolean;
  activeFocus?: boolean;
  accent?: string;
  children: any;
  onSelect?: () => void;
}) {
  const bg = () => (props.selected ? (props.activeFocus ? theme.selection : theme.selectionDim) : undefined);
  const accent = () => props.accent ?? theme.accent;
  return (
    <box
      id={props.id}
      flexDirection="row"
      width="100%"
      backgroundColor={bg()}
      onMouseUp={() => props.onSelect?.()}
    >
      <text fg={props.selected ? (props.activeFocus ? accent() : theme.muted) : theme.bg}>
        {props.selected ? glyphs.focus : " "}
      </text>
      <box flexDirection="column" flexGrow={1} flexShrink={1}>
        {props.children}
      </box>
    </box>
  );
}
