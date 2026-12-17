import { For } from "solid-js";
import { theme } from "../../core/theme.ts";

export function KbdLine(props: { label: string; items: Array<{ key: string; label: string; disabled?: boolean; reason?: string | null }> }) {
  return (
    <box flexDirection="row" gap={2} flexWrap="wrap" marginTop={1}>
      <text fg={theme.muted}>{props.label}</text>
      <For each={props.items}>
        {(item) => (
          <text fg={item.disabled ? theme.dim : theme.text}>
            <span fg={item.disabled ? theme.dim : theme.accent}>{item.key}</span>
            {` ${item.label}${item.disabled && item.reason ? ` (${item.reason})` : ""}`}
          </text>
        )}
      </For>
    </box>
  );
}
