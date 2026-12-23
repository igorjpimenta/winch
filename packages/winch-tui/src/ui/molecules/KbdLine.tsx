import { For } from "solid-js";
import { theme } from "../theme.ts";

export function KbdLine(props: { label: string; items: Array<{ key: string; label: string; disabled?: boolean; reason?: string | null }> }) {
  return (
    <box width="100%" marginTop={1}>
      <text fg={theme.muted} wrapMode="word">
        <span style={{ fg: theme.dim }}>{`${props.label} `}</span>
        <For each={props.items}>
          {(item) => (
            <span>
              <span style={{ fg: item.disabled ? theme.dim : theme.accent, bold: true }}>{item.key}</span>
              <span style={{ fg: item.disabled ? theme.dim : theme.text }}>{` ${item.label}${item.disabled && item.reason ? ` (${item.reason})` : ""}   `}</span>
            </span>
          )}
        </For>
      </text>
    </box>
  );
}
