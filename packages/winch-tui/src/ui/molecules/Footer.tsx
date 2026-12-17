import { For } from "solid-js";
import { theme } from "../../core/theme.ts";

export function Footer(props: { hints: Array<{ key: string; label: string; disabled?: boolean }>; right?: string }) {
  return (
    <box flexDirection="row" width="100%" paddingX={1} justifyContent="space-between" backgroundColor={theme.panelAlt}>
      <box flexDirection="row" gap={2} flexWrap="wrap" flexGrow={1}>
        <For each={props.hints}>
          {(hint) => (
            <text fg={hint.disabled ? theme.dim : theme.muted}>
              <span fg={hint.disabled ? theme.dim : theme.accent}>{hint.key}</span>
              {` ${hint.label}`}
            </text>
          )}
        </For>
      </box>
      <box flexShrink={0}>
        <text fg={theme.muted}>
          <span fg={theme.accent}>?</span> help
        </text>
      </box>
    </box>
  );
}
