import { For, Show } from "solid-js";
import { TextAttributes } from "@opentui/core";
import { theme } from "../../core/theme.ts";
import { glyphs } from "../../core/theme.ts";

export function SubTabs(props: {
  tabs: Array<{ id: string; label: string; count?: number }>;
  current: string | null;
  activeFilters?: Array<{ field: string; label: string; value: string }>;
  onSelect: (id: string) => void;
}) {
  return (
    <box flexDirection="row" justifyContent="space-between" width="100%" flexShrink={0} paddingX={1} paddingY={0} backgroundColor={theme.panel}>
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
                  fg={active() ? theme.accent : theme.muted}
                  attributes={active() ? TextAttributes.BOLD : undefined}
                >
                  {active() ? `[${label()}]` : ` ${label()} `}
                </text>
              </box>
            );
          }}
        </For>
      </box>
      <box flexDirection="row" gap={1} alignItems="center">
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
