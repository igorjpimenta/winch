import { For, Show } from "solid-js";
import { TextAttributes } from "@opentui/core";
import { theme, glyphs } from "../theme.ts";

export function SubTabs(props: {
  tabs: Array<{ id: string; label: string; count?: number }>;
  current: string | null;
  activeFilters?: Array<{ field: string; label: string; value: string }>;
  accent?: string;
  onSelect: (id: string) => void;
}) {
  const accent = () => props.accent ?? theme.accent;
  return (
    <box
      flexDirection="row"
      justifyContent="space-between"
      width="100%"
      flexShrink={0}
      paddingX={1}
      gap={1}
      backgroundColor={theme.panelHeader}
    >
      <box flexDirection="row" gap={1}>
        <For each={props.tabs}>
          {(tab) => {
            const active = () => props.current === tab.id;
            const label = () => `${tab.label}${tab.count !== undefined ? ` ${tab.count}` : ""}`;
            return (
              <box
                paddingX={1}
                backgroundColor={active() ? theme.selection : undefined}
                onMouseUp={() => props.onSelect(tab.id)}
              >
                <text
                  fg={active() ? accent() : theme.muted}
                  attributes={active() ? TextAttributes.BOLD : undefined}
                >
                  {`${active() ? glyphs.dot : " "} ${label()}`}
                </text>
              </box>
            );
          }}
        </For>
      </box>
      <box flexDirection="row" gap={1} alignItems="center" flexShrink={0}>
        <For each={props.activeFilters ?? []}>
          {(chip) => (
            <text fg={theme.accentAlt} bg={theme.chipBg}>
              {` ${chip.label}:${chip.value} ${glyphs.cross} `}
            </text>
          )}
        </For>
        <text fg={theme.dim}>/ filter  x clear</text>
      </box>
    </box>
  );
}
