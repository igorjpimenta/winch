import { For } from "solid-js";
import { TextAttributes } from "@opentui/core";
import { VIEWS } from "../../state/navigation.ts";
import { theme } from "../../core/theme.ts";

export function TopTabs(props: {
  currentView: string;
  badges: Record<string, { text?: string }>;
  onSelect: (view: string) => void;
}) {
  return (
    <box flexDirection="row" width="100%" paddingX={1} gap={1} backgroundColor={theme.panelAlt}>
      <For each={VIEWS}>
        {(view) => {
          const active = () => props.currentView === view.id;
          const badge = () => props.badges?.[view.id]?.text ?? "";
          return (
            <box
              flexDirection="row"
              gap={0}
              paddingX={1}
              backgroundColor={active() ? theme.selection : undefined}
              onMouseUp={() => props.onSelect(view.id)}
            >
              <text
                fg={active() ? theme.accent : theme.muted}
                attributes={active() ? TextAttributes.BOLD : undefined}
              >
                {`${view.key} ${view.label}${badge() ? ` ${badge()}` : ""}`}
              </text>
            </box>
          );
        }}
      </For>
    </box>
  );
}
