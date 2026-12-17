import { For } from "solid-js";
import { TextAttributes } from "@opentui/core";
import { useTerminalDimensions } from "@opentui/solid";
import { DialogFrame, DialogFooterHints } from "./DialogFrame.tsx";
import { theme } from "../../core/theme.ts";
import { keymap } from "../../core/keymap.ts";

export function DialogHelp() {
  const dimensions = useTerminalDimensions();
  const sections = keymap.helpSections();
  const height = () => Math.max(6, Math.min(26, dimensions().height - 12));
  return (
    <DialogFrame
      title="Help"
      subtitle="shortcuts by layer"
      size="xlarge"
      footer={<DialogFooterHints hints={[{ key: "PgUp/PgDn", label: "scroll" }, { key: "Esc", label: "close" }, { key: "Enter", label: "close" }]} />}
    >
      <scrollbox height={height()} scrollY={true} scrollX={false}>
        <box flexDirection="column" gap={1} width="100%">
          <For each={sections}>
            {(section) => (
              <box flexDirection="column" width="100%">
                <text fg={theme.accentAlt} attributes={TextAttributes.BOLD}>
                  {section.title}
                </text>
                <For each={section.entries}>
                  {(entry) => (
                    <box flexDirection="row" gap={1} width="100%">
                      <box width={12} flexShrink={0}>
                        <text fg={theme.accent}>{entry.display}</text>
                      </box>
                      <box width={16} flexShrink={0}>
                        <text fg={theme.text}>{entry.label}</text>
                      </box>
                      <text fg={theme.muted} wrapMode="word" flexGrow={1}>
                        {entry.description}
                      </text>
                    </box>
                  )}
                </For>
              </box>
            )}
          </For>
        </box>
      </scrollbox>
    </DialogFrame>
  );
}
