import { For, Show, createEffect } from "solid-js";
import { TextAttributes } from "@opentui/core";
import { useTerminalDimensions } from "@opentui/solid";
import { DialogFrame, DialogFooterHints } from "./DialogFrame.tsx";
import { theme } from "../../core/theme.ts";

export function ChoiceDialog(props: {
  title: string;
  subtitle?: string;
  entries: Array<{ id: string | null; label: string; subtitle?: string }>;
  selectedIndex: number;
  onSelect: (entry: any, index: number) => void;
}) {
  const dimensions = useTerminalDimensions();
  const height = () => Math.max(5, Math.min(16, dimensions().height - 14));
  let scrollRef: any;
  createEffect(() => {
    const idx = props.selectedIndex;
    if (!scrollRef) return;
    queueMicrotask(() => {
      try { scrollRef?.scrollChildIntoView(`choice-opt-${idx}`, { align: "nearest" }); } catch { /* layout pending */ }
    });
  });
  return (
    <DialogFrame
      title={props.title}
      subtitle={props.subtitle}
      size="medium"
      footer={
        <DialogFooterHints
          hints={[
            { key: "↑↓", label: "move" },
            { key: "Enter", label: "choose" },
            { key: "Esc", label: "cancel" },
          ]}
        />
      }
    >
      <scrollbox ref={(el: any) => { scrollRef = el; }} height={height()} scrollY={true} scrollX={false}>
        <For each={props.entries}>
          {(entry, idx) => {
            const selected = () => idx() === props.selectedIndex;
            return (
              <box
                id={`choice-opt-${idx()}`}
                flexDirection="row"
                width="100%"
                gap={1}
                backgroundColor={selected() ? theme.selection : undefined}
                onMouseUp={() => props.onSelect(entry, idx())}
              >
                <text fg={selected() ? theme.accent : theme.dim}>{selected() ? "▌" : " "}</text>
                <box flexDirection="column" flexGrow={1}>
                  <text fg={theme.text} attributes={selected() ? TextAttributes.BOLD : undefined}>{entry.label}</text>
                  <Show when={entry.subtitle}>
                    <text fg={theme.muted}>{entry.subtitle}</text>
                  </Show>
                </box>
              </box>
            );
          }}
        </For>
      </scrollbox>
    </DialogFrame>
  );
}
