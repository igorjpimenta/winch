import { For, Show, createEffect } from "solid-js";
import { TextAttributes } from "@opentui/core";
import { useTerminalDimensions } from "@opentui/solid";
import { DialogFrame, DialogFooterHints } from "./DialogFrame.tsx";
import { theme } from "../../core/theme.ts";

export interface DialogSelectEntry {
  key?: string;
  id?: string;
  group?: string;
  title: string;
  subtitle?: string;
  shortcut?: string;
  disabled?: boolean;
  reason?: string;
}

export function DialogSelect(props: {
  title: string;
  subtitle?: string;
  query: string;
  onQueryInput: (value: string) => void;
  placeholder?: string;
  entries: DialogSelectEntry[];
  selectedIndex: number;
  footerHints?: Array<{ key: string; label: string }>;
  loading?: boolean;
  errorText?: string | null;
  emptyText?: string;
  size?: "medium" | "large" | "xlarge";
  onRowClick?: (entry: DialogSelectEntry, index: number) => void;
}) {
  const dimensions = useTerminalDimensions();
  let scrollRef: any;
  const bodyHeight = () => Math.max(5, Math.min(18, dimensions().height - 12));
  const grouped = () => {
    const out: Array<{ type: "group"; title: string } | { type: "entry"; entry: DialogSelectEntry; index: number }> = [];
    let lastGroup: string | undefined;
    let index = 0;
    for (const entry of props.entries) {
      if (entry.group && entry.group !== lastGroup) {
        out.push({ type: "group", title: entry.group });
        lastGroup = entry.group;
      }
      out.push({ type: "entry", entry, index });
      index += 1;
    }
    return out;
  };
  createEffect(() => {
    const idx = props.selectedIndex;
    if (!scrollRef) return;
    queueMicrotask(() => {
      try {
        scrollRef?.scrollChildIntoView(`dialog-opt-${idx}`, { align: "nearest" });
      } catch { /* layout not ready */ }
    });
  });
  return (
    <DialogFrame
      title={props.title}
      subtitle={props.subtitle}
      size={props.size ?? "large"}
      footer={
        <DialogFooterHints
          hints={[
            ...(props.footerHints ?? [{ key: "↑↓", label: "move" }, { key: "Enter", label: "run" }, { key: "Esc", label: "close" }]),
          ]}
        />
      }
    >
      <box flexDirection="row" gap={1} alignItems="center" width="100%" marginBottom={1}>
        <text fg={theme.accent}>›</text>
        <box flexGrow={1} border borderStyle="single" borderColor={theme.border} backgroundColor={theme.panelAlt} paddingX={1} height={3}>
          <input
            value={props.query}
            focused={true}
            placeholder={props.placeholder ?? "type to filter"}
            onInput={(value) => props.onQueryInput(value)}
          />
        </box>
        <Show when={props.loading}>
          <text fg={theme.warn}>⠋ searching</text>
        </Show>
      </box>
      <Show when={props.errorText}>
        <text fg={theme.danger} wrapMode="word">{`search failed: ${props.errorText}`}</text>
      </Show>
      <Show
        when={props.entries.length > 0}
        fallback={
          <box height={4} alignItems="center" justifyContent="center">
            <text fg={theme.muted}>{props.emptyText ?? "no matches"}</text>
          </box>
        }
      >
        <scrollbox
          ref={(el: any) => { scrollRef = el; }}
          height={bodyHeight()}
          scrollY={true}
          scrollX={false}
        >
          <For each={grouped()}>
            {(item) => (
              <Show
                when={item.type === "entry"}
                fallback={
                  <box marginTop={1} marginBottom={0}>
                    <text fg={theme.accentAlt} attributes={TextAttributes.BOLD}>
                      {` ${item.title}`}
                    </text>
                  </box>
                }
              >
                {(() => {
                  const entry = item.entry;
                  const index = item.index;
                  const selected = () => index === props.selectedIndex;
                  return (
                    <box
                      id={`dialog-opt-${index}`}
                      flexDirection="row"
                      width="100%"
                      gap={1}
                      backgroundColor={selected() ? theme.selection : undefined}
                      onMouseUp={() => props.onRowClick?.(entry, index)}
                    >
                      <text fg={selected() ? theme.accent : theme.dim}>{selected() ? "▌" : " "}</text>
                      <box flexGrow={1} flexShrink={1} flexDirection="column">
                        <text fg={entry.disabled ? theme.dim : theme.text} attributes={selected() && !entry.disabled ? TextAttributes.BOLD : undefined}>
                          {entry.title}
                        </text>
                        <Show when={entry.subtitle}>
                          <text fg={entry.disabled ? theme.dim : theme.muted}>{entry.subtitle}</text>
                        </Show>
                      </box>
                      <Show when={entry.shortcut}>
                        <text fg={theme.accent}>{entry.shortcut}</text>
                      </Show>
                    </box>
                  );
                })()}
              </Show>
            )}
          </For>
        </scrollbox>
      </Show>
    </DialogFrame>
  );
}
