import { For } from "solid-js";
import { theme } from "../theme.ts";

export function Footer(props: { hints: Array<{ key: string; label: string; disabled?: boolean }>; right?: string }) {
  return (
    <box
      flexDirection="row"
      width="100%"
      height={2}
      paddingX={1}
      justifyContent="space-between"
      backgroundColor={theme.panelFoot}
      border={["top"]}
      borderColor={theme.borderSoft}
      flexShrink={0}
      overflow="hidden"
    >
      <box flexDirection="row" gap={1} flexGrow={1} overflow="hidden">
        <For each={props.hints}>
          {(hint) => (
            <text fg={hint.disabled ? theme.dim : theme.muted} flexShrink={0}>
              <span style={{ fg: hint.disabled ? theme.dim : theme.accent, bold: true }}>{hint.key}</span>
              {` ${hint.label}`}
            </text>
          )}
        </For>
      </box>
      <box flexDirection="row" gap={1} flexShrink={0} paddingLeft={1}>
        <text fg={theme.muted}>
          <span style={{ fg: theme.accent, bold: true }}>Ctrl+P</span>
          {" palette"}
        </text>
        <text fg={theme.muted}>
          <span style={{ fg: theme.accent, bold: true }}>?</span>
          {" help"}
        </text>
      </box>
    </box>
  );
}
