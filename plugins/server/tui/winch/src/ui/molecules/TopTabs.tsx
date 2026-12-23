import { For, Show } from "solid-js";
import { VIEWS } from "../../state/navigation.ts";
import { theme, glyphs } from "../theme.ts";

function badgeColor(viewId: string, badge: string) {
  if (!badge) return theme.dim;
  if (viewId === "dispatch" && badge.startsWith("!")) return theme.warn;
  if (viewId === "events") return theme.accentAlt;
  if (viewId === "queues" && badge.includes("+")) return theme.accentWarm;
  return theme.accent;
}

export function TopTabs(props: {
  currentView: string;
  badges: Record<string, { text?: string }>;
  onSelect: (view: string) => void;
}) {
  return (
    <box
      flexDirection="row"
      width="100%"
      paddingX={1}
      gap={1}
      backgroundColor={theme.bg}
      border={["bottom"]}
      borderColor={theme.borderSoft}
      flexShrink={0}
    >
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
              <text>
                <span style={{ fg: active() ? theme.accent : theme.dim, bold: active() }}>
                  {`${active() ? glyphs.focus : " "}${view.key} `}
                </span>
                <span
                  style={{ fg: active() ? theme.textStrong : theme.muted, bold: active() }}
                >
                  {view.label}
                </span>
                <Show when={badge()}>
                  <span style={{ fg: badgeColor(view.id, badge()), bold: true }}>{` ${badge()}`}</span>
                </Show>
              </text>
            </box>
          );
        }}
      </For>
    </box>
  );
}
